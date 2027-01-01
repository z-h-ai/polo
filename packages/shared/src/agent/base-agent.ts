import { randomUUID } from 'node:crypto';
/**
 * BaseAgent Abstract Class
 *
 * Shared base class for all AI agent backends (ClaudeAgent, PiAgent).
 * Extracts common functionality including:
 * - Model/thinking configuration
 * - Permission mode management (via PermissionManager)
 * - Source management (via SourceManager)
 * - Planning heuristics (via PlanningAdvisor)
 * - Config watching (via ConfigWatcherManager)
 * - Usage tracking (via UsageTracker)
 *
 * Provider-specific behavior (chat, abort, capabilities) is implemented in subclasses.
 */

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, resolve, sep } from 'node:path';
import { parseReadCommand } from './backend/read-patterns.ts';

import type { AgentEvent } from '@polo-ai/core/types';
import type { FileAttachment } from '../utils/files.ts';
import { expandPath } from '../utils/paths.ts';
import { buildTransferredSessionContext } from './conversation-summary.ts';
import type { ThinkingLevel } from './thinking-levels.ts';
import { DEFAULT_THINKING_LEVEL, normalizeThinkingLevel } from './thinking-levels.ts';
import type { PermissionMode } from './mode-manager.ts';
import type { LoadedSource } from '../sources/types.ts';
import { buildCallLlmRequest, type LLMQueryRequest, type LLMQueryOptions, type LLMQueryResult } from './llm-tool.ts';
import { getLlmConnections, getDefaultLlmConnection } from '../config/storage.ts';
import { getProductSpaceContextStorage } from '../config/preferences.ts';
import { loadAllSources } from '../sources/storage.ts';
import type { ApiServerConfig } from '../mcp/mcp-pool.ts';

import type {
  AgentBackend,
  ChatOptions,
  PermissionCallback,
  PlanCallback,
  AuthCallback,
  SourceChangeCallback,
  SourceActivationCallback,
  SdkMcpServerConfig,
  BackendConfig,
  PostInitResult,
  BridgeUpdateContext,
  RecoveryMessage,
} from './backend/types.ts';
import { AbortReason } from './backend/types.ts';
import type { AuthRequest } from './session-scoped-tools.ts';
import { parseRequestUserInputArgs, type GoalUpdateReport, type RequestUserInputQuestionArgs } from '@polo-ai/session-tools-core';
import type { Workspace } from '../config/storage.ts';

// Core modules
import { PermissionManager } from './core/permission-manager.ts';
import { SourceManager } from './core/source-manager.ts';
import { PromptBuilder } from './core/prompt-builder.ts';
import { PathProcessor } from './core/path-processor.ts';
import { ConfigWatcherManager, type ConfigWatcherManagerCallbacks } from './core/config-watcher-manager.ts';
import { UsageTracker, type UsageUpdate } from './core/usage-tracker.ts';
import {
  DesignationStore,
  FolderMemory,
  deriveLastCdTarget,
} from './core/local-access-scope.ts';
import { prepareContext, defaultLooseAncestors, type PreparedDesignationContext } from './core/literal-designation.ts';
import type { RememberedGrantScope } from './core/remembered-grants.ts';
import type { InvocationSource } from '../protocol/dto.ts';
import type { LocalAccessGuardInput } from './core/pre-tool-use.ts';
import { PrerequisiteManager } from './core/prerequisite-manager.ts';

// Automation system for agent events
import type { AutomationSystem } from '../automations/automation-system.ts';
import type { AgentEvent as AutomationAgentEvent, SdkAutomationInput } from '../automations/types.ts';
import { defaultWorkspaceSessionStorage } from '../sessions/session-storage.ts';
import { getMiniAgentSystemPrompt } from '../prompts/system.ts';
import { buildTitlePrompt, buildRegenerateTitlePrompt, validateTitle } from '../utils/title-generator.ts';

// Skill extraction for Codex/Copilot backends (Claude uses native SDK Skill tool)
import { parseMentions, resolveSkillMentions, resolveSourceMentions, resolveFileMentions } from '../mentions/index.ts';
import { formatCanonicalSkillDiscovery, formatSkillHitHints } from './canonical-skill-discovery.ts';
import { loadAllSkills, loadBundledSkills, loadEffectiveBundledSkills, GLOBAL_AGENT_SKILLS_DIR, PROJECT_AGENT_SKILLS_DIR } from '../skills/storage.ts';
import { BUNDLED_CREATE_APP_SKILL_SLUG } from '../skills/bundled.ts';
import { isGenerativeUiCanvasEnabled } from '../config/generative-ui.ts';

// ============================================================
// POO-425 literal-path designation (rule 10) — buffer limits
// ============================================================

/** How many of the user's own recent messages the designation consults. */
const RECENT_USER_MESSAGE_LIMIT = 20;
/** A single message longer than this is truncated before entering the buffer. */
const RECENT_USER_MESSAGE_MAX_CHARS = 64 * 1024;

// ============================================================
// Mini Agent Configuration
// ============================================================

/**
 * Mini agent configuration - shared across all backends.
 * Centralized here to avoid duplication between Claude/Codex agents.
 */
export interface MiniAgentConfig {
  /** Whether mini agent mode is enabled */
  enabled: boolean;
  /** Allowed tools for mini agent mode */
  tools: readonly string[];
  /** MCP server keys to include (others filtered out) */
  mcpServerKeys: readonly string[];
  /** Thinking/reasoning should be minimized */
  minimizeThinking: boolean;
}

// ============================================================
// Spawn Session Types
// ============================================================

export interface SpawnSessionRequest {
  prompt: string;
  name?: string;
  llmConnection?: string;
  model?: string;
  enabledSourceSlugs?: string[];
  permissionMode?: PermissionMode;
  thinkingLevel?: ThinkingLevel;
  labels?: string[];
  workingDirectory?: string;
  attachments?: Array<{ path: string; name?: string }>;
}

export interface SpawnSessionResult {
  sessionId: string;
  name: string;
  status: 'started';
  connection?: string;
  model?: string;
}

export interface SpawnSessionHelpResult {
  connections: Array<{
    slug: string;
    name: string;
    isDefault: boolean;
    providerType: string;
    models: string[];
    defaultModel?: string;
  }>;
  sources: Array<{
    slug: string;
    name: string;
    type: string;
    enabled: boolean;
  }>;
  defaults: {
    defaultConnection: string | null;
    permissionMode: string;
  };
}

/** Tool list for mini agents - quick config edits only */
export const MINI_AGENT_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash'] as const;

/** MCP servers for mini agents - minimal set (docs tools are now bundled in session) */
export const MINI_AGENT_MCP_KEYS = ['session'] as const;

// ============================================================
// BaseAgent Abstract Class
// ============================================================

/**
 * Abstract base class for agent backends.
 *
 * Provides:
 * - Common state management (model, thinking, workspace, session)
 * - Core module delegation (PermissionManager, SourceManager, etc.)
 * - Callback declarations for UI integration
 *
 * Subclasses must implement:
 * - backendName: Display name for error messages ('Claude', 'Codex', etc.)
 * - chat(): Provider-specific agentic loop
 * - abort(): Provider-specific abort handling
 * - capabilities(): Provider-specific capabilities
 * - respondToPermission(): Provider-specific permission resolution
 * - destroy(): Provider-specific cleanup
 * - runMiniCompletion(): Simple text completion using backend's auth
 */

// ---------------------------------------------------------------------------
// POO-205 C7b (P1-5): the committed-space kind reader behind
// BaseAgent.isEnterpriseSession — same source as the session layer's
// reader (the account's verified product-space list). Module-level seam so
// tests never touch the preferences file.
// ---------------------------------------------------------------------------
type EnterpriseSessionKindReader = (accountId: string, productSpaceId: string) => string | null;

const defaultEnterpriseSessionKindReader: EnterpriseSessionKindReader = (accountId, productSpaceId) => {
  try {
    const verified = getProductSpaceContextStorage(accountId)?.verifiedContext;
    return verified?.list.productSpaces.find(space => space.id === productSpaceId)?.kind ?? null;
  } catch {
    return null;
  }
};

let enterpriseSessionKindReader: EnterpriseSessionKindReader = defaultEnterpriseSessionKindReader;

/** Test seam: pin the committed-space kind reader for one file. */
export function setEnterpriseSessionKindReaderForTests(reader: EnterpriseSessionKindReader | null): void {
  enterpriseSessionKindReader = reader ?? defaultEnterpriseSessionKindReader;
}

export abstract class BaseAgent implements AgentBackend {
  // ============================================================
  // Backend Identity
  // ============================================================
  protected abstract backendName: string;

  /** Whether this backend supports session branching. Subclasses can override. */
  protected _supportsBranching = true;
  get supportsBranching(): boolean { return this._supportsBranching; }

  // ============================================================
  // Configuration (protected for subclass access)
  // ============================================================
  protected config: BackendConfig;
  protected workingDirectory: string;
  protected _sessionId: string;

  // ============================================================
  // Model Configuration (protected for subclass access)
  // ============================================================
  protected _model: string;
  protected _thinkingLevel: ThinkingLevel;

  // ============================================================
  // Core Modules (protected for subclass access)
  // ============================================================
  protected permissionManager: PermissionManager;
  protected sourceManager: SourceManager;
  protected promptBuilder: PromptBuilder;
  protected pathProcessor: PathProcessor;
  protected configWatcherManager: ConfigWatcherManager | null = null;
  protected usageTracker: UsageTracker;
  protected prerequisiteManager: PrerequisiteManager;
  protected automationSystem?: AutomationSystem;

  // ============================================================
  // Additional State (protected for subclass access)
  // ============================================================
  protected temporaryClarifications: string | null = null;

  // ============================================================
  // Source activation auto-retry (routed through the existing source_activated
  // + forceAbort + auto_retry pipeline used for tool-call errors).
  //
  // When a session-scoped tool (source_test) successfully activates a new source
  // mid-turn, the Claude SDK's mcpServers is already frozen for the current query
  // (and Pi's tool registry is only refreshed between turns). The only way to
  // expose the new tools is to end the current turn and auto-resend the user's
  // original message with a "[{slug} activated]" suffix — same as what happens
  // when a model directly calls an unknown tool on an inactive source.
  //
  // activateSourceInSessionFn in SessionManager sets this; the per-backend event
  // loop consumes it after yielding the source_test tool_result.
  // ============================================================
  protected _pendingSourceActivationRestart: { sourceSlug: string; userMessage: string } | null = null;
  protected _currentTurnUserMessage: string | null = null;

  setPendingSourceActivationRestart(pending: { sourceSlug: string; userMessage: string }): void {
    // First-writer-wins under parallel `mcp__session__source_test` calls. The
    // overwrite race itself is harmless (each activation runs independently and
    // succeeds), but the surviving slug is what the renderer displays in the
    // "[{slug} activated]" suffix on the auto-resend. Keeping the first writer
    // gives a stable user-facing label without forcing all source_tests to
    // serialize. See #790.
    if (this._pendingSourceActivationRestart) {
      this.debug(
        `source-activation restart already pending (${this._pendingSourceActivationRestart.sourceSlug}); ignoring overlapping activation of "${pending.sourceSlug}"`,
      );
      return;
    }
    this._pendingSourceActivationRestart = pending;
  }

  consumePendingSourceActivationRestart(): { sourceSlug: string; userMessage: string } | null {
    const pending = this._pendingSourceActivationRestart;
    this._pendingSourceActivationRestart = null;
    return pending;
  }

  getCurrentTurnUserMessage(): string | null {
    return this._currentTurnUserMessage;
  }

  protected setCurrentTurnUserMessage(message: string | null): void {
    this._currentTurnUserMessage = message;
  }

  // ============================================================
  // Callbacks (public for facade wiring)
  // ============================================================
  onPermissionRequest: PermissionCallback | null = null;
  onPlanSubmitted: PlanCallback | null = null;
  /**
   * POO-565 U8 (Q22): the plan-mode confirmation state machine. The POO-566
   * "request plan mode" tool awaits the host's resolution (user action or the
   * 60s window) through this callback; the SessionManager wires it
   * guard-wrapped like onPlanSubmitted.
   */
  onPlanModeRequested: ((request: import('@polo-ai/session-tools-core').PlanModeRequestPayload) => Promise<import('@polo-ai/session-tools-core').PlanModeRequestOutcome>) | null = null;
  onAuthRequest: AuthCallback | null = null;
  /**
   * Question request callback. `generationAtRequest` is the processing
   * generation of the turn that issued the request_user_input tool call —
   * snapshotted by THIS agent at tool-completion handling time (synchronous
   * with the issuing turn's event stream, via {@link sessionTurnGeneration})
   * and carried through the closure, so the SessionManager can reject a
   * callback whose turn was stopped/superseded before it executed.
   */
  onQuestionRequested: ((questions: RequestUserInputQuestionArgs[], generationAtRequest: number) => void | Promise<void>) | null = null;
  /**
   * POO-331 S3: app-decision asking channel (chat-side write tools —
   * install_project_skill conflict). Same generation-binding discipline as
   * onQuestionRequested: the tool handler snapshots the issuing turn's
   * generation AT TOOL-CALL INITIATION and carries it immutably, so the
   * SessionManager can reject a callback whose turn was stopped/superseded.
   */
  onAppDecisionRequested: ((decision: import('@polo-ai/session-tools-core').AppDecisionRequest, generationAtRequest: number) => void | Promise<void>) | null = null;
  /**
   * POO-134: goal_update report channel. Only wired on Goal turns; the
   * SessionManager's GoalController re-validates every report against the
   * GoalID/runGeneration captured when the turn started, so a stale or
   * out-of-scope report never mutates Goal state.
   */
  onGoalUpdateReport: ((report: GoalUpdateReport, generationAtRequest: number) => void | Promise<void>) | null = null;
  /**
   * Per-turn capability flag: whether the request_user_input tool is visible.
   * Set by the SessionManager before each turn (desktop interactive sessions
   * only — messaging/automation/headless/internal turns fail closed).
   */
  allowRequestUserInput = false;
  /**
   * Per-turn capability flag: whether the render_ui tool (Generative UI
   * inline cards) is visible. Set by the SessionManager before each turn —
   * desktop interactive sessions with the generativeUI.inline toggle on;
   * every other combination fails closed.
   */
  allowRenderUi = false;
  /**
   * Per-turn capability flag: whether the generate_app tool (Generative UI
   * canvas apps) is visible. Set by the SessionManager before each turn —
   * desktop interactive sessions with the generativeUI.canvas toggle on;
   * every other combination fails closed.
   */
  allowGenerateApp = false;
  /**
   * Per-turn capability flag: whether the goal_update tool (POO-134 structured
   * goal reporting) is visible. Set by the SessionManager before each turn —
   * ONLY turns that belong to the session's active Goal; ordinary chat turns,
   * paused Goals and terminal Goals all fail closed.
   */
  allowGoalUpdate = false;
  /**
   * POO-196: per-turn capability flag: whether the project_context_search /
   * project_context_read tools are visible. Set by the SessionManager before
   * each turn — ONLY turns whose session is bound to the CURRENTLY committed
   * enterprise project with valid membership; every other turn fails closed.
   */
  allowProjectContext = false;
  /**
   * POO-486 P1-4: per-turn capability flags, ONE PER CONNECTOR FAMILY: the
   * Feishu trio / DingTalk pair / WeCom pair are visible only on turns
   * whose session's CURRENT space has THAT family connected. Set by the
   * SessionManager before each turn; every other turn fails closed.
   * (Review round: the single allowConnectorTools flag left tools of
   * never-connected connectors visible — visibility now follows the family.)
   */
  allowFeishuConnectorTools = false;
  allowDingtalkConnectorTools = false;
  allowWecomConnectorTools = false;
  /**
   * POO-365 (rule 11): per-turn capability flag: whether the in-app local
   * folder confirm card may be shown. Set by the SessionManager before each
   * turn — desktop sources on non-hidden, non-mini sessions ONLY, WITHOUT
   * the edit-popover exception of allowRequestUserInput. When false, a
   * `local_folder_access` prompt is denied with the unattended guidance
   * before any card is created. POO-412 (rule 13): in a non-ask mode, being
   * true also lets personal-folder access pass through the pipeline without
   * a card.
   */
  allowLocalFolderAsking = false;
  /**
   * POO-365 (rule 01): the session's accumulated explicitly designated paths.
   * Fed ONLY from human-authored turns (desktop / messaging / automation) —
   * the chat() message's path-shaped words, attachment original/copy
   * locations (a folder attachment is the whole folder), and the session's
   * selected working directory. Internal and spawn_session-originated turns
   * never write here.
   */
  protected readonly designatedPaths = new DesignationStore();
  /**
   * POO-425 (rule 10): the last ~20 user-authored messages, verbatim (each
   * truncated at 64k chars). Fed ONLY from human-authored turns — the
   * classifier consults these for the literal-path designation
   * (「用户亲手给的」); no message parsing happens anywhere else. Cleared
   * when the agent is destroyed (a rebuilt agent starts empty, same as the
   * DesignationStore).
   */
  private recentUserMessages: string[] = [];
  /**
   * POO-425: the session-held designation cache (a `prepareContext` result).
   * Passed back into the classifier on every call so message normalization
   * is memoized across turns instead of re-run per tool call.
   */
  private designationCache: PreparedDesignationContext | null = null;
  /**
   * POO-425 (rule 05/06): which project/workspace persistent 「以后都不再
   * 问」 grants belong to. Set by the SessionManager (derived from the
   * managed session). Only attended sessions ever consult it; `null` = no
   * persistent memory.
   */
  private rememberedGrantScope: RememberedGrantScope | null = null;
  /**
   * POO-425 (real-client e2e): location roots the user allowed with
   * 「允许一次」 in the CURRENT human turn — 「允许一次」 covers the rest of
   * the request. Cleared when the next human turn starts.
   */
  private turnRememberedFolders: string[] = [];
  /**
   * POO-365: the invocation source bound to the turn that is actually
   * starting. `null` (= never set — bare test constructions) is treated as
   * internal: no designation collection, no folder card.
   */
  protected currentTurnInvocationSource: InvocationSource | null = null;
  /** POO-365: attachment locations of the current HUMAN turn (own territory). */
  protected currentTurnAttachmentPaths: string[] = [];
  /** POO-365: resolved target of the session's last executed `cd` (rule 04). */
  protected sessionLastCdTarget: string | undefined;
  /** POO-365: the session's OWN project dir under ~/Polo/项目文件 (own territory). */
  private localAccessProjectDir: string | null = null;
  /**
   * POO-358 (POL-379): per-turn capability flag — whether this turn may WRITE
   * the project's files & facts (the `upload_project_files` and
   * `project_context_suggest` visibility gate). Set by the SessionManager
   * before each turn from the shared capability probe; a probe FAILURE reads
   * as writable (visibility is only visibility — the admin re-judges every
   * call). Default true keeps every existing consumer's tool set unchanged.
   */
  projectFilesWritable = true;
  /**
   * POO-450 (U6): per-turn capability flag — whether this turn may use the
   * file-editor session tools (`edit_file_at` / `open_file_in_sidebar`). The
   * SessionManager folds the whole per-turn matrix into this one flag at the
   * eligibility boundary: safe mode never arms; ask mode arms only when the
   * send carries the user's named-file authorization; allow-all arms; a
   * managers-policy project keeps non-admin members unarmed. Default false
   * (fail closed) — every consumer that does not know the flag keeps its
   * exact previous tool set. Visibility only: the facade re-judges the
   * named-file grant and the location grant per call.
   */
  allowFileEditAt = false;
  /**
   * POO-533: per-turn capability flag — whether this turn exposes the
   * delegate tool (one-shot sub-brain). The SessionManager arms it per turn
   * only when at least one delegate tier is configured (deployed
   * delegatePolicy) and the session is neither hidden nor mini. Default false
   * (fail closed) — with no policy deployed the toolset is byte-for-byte
   * unchanged. Visibility only: the coordinator re-judges tier/budget per
   * call, and the brain's tool whitelist is structural.
   */
  allowDelegate = false;
  /**
   * POO-552 (U6/D2): per-turn capability flag — whether this turn exposes
   * send_chat_file (send one local file to this session's bound chat). The
   * SessionManager arms it per turn only when the workspace runs a message
   * channel AND the session has a CONNECTED media-capable binding. Default
   * false (fail closed) — an unarmed turn's toolset is byte-for-byte
   * unchanged. Visibility only: the session layer re-judges path/rate per
   * call and the messaging registry re-judges the binding per send.
   */
  allowChatFileSend = false;
  /**
   * POO-566 D4: per-turn capability flag — whether this turn exposes the
   * request_plan_mode tool. The SessionManager arms it per turn ONLY for
   * desktop attended turns (not hidden, not mini) on a backend that can host
   * the plan overlay (planModeSupportedForSession) — the Claude backend and
   * every unattended entry keep the tool invisible (not registered, not
   * registered-then-refusing). Default false (fail closed) — every consumer
   * that does not know the flag keeps its exact previous tool set.
   * Visibility only: the host's U8 state machine re-judges desktop
   * eligibility and backend support per call.
   */
  allowPlanModeRequest = false;
  /**
   * POO-667 C0: per-turn capability flag — whether this turn exposes the 13
   * Polo capability tools (project lifecycle, member management, Feishu
   * connector lifecycle). C0 ships the pass-through plumbing ONLY — the
   * SessionManager arms it per turn with computeCapabilityToolsEligibility
   * in C1, so the default false (fail closed) keeps every existing
   * consumer's tool set byte-for-byte unchanged. Visibility only: every
   * call is re-authorized behind the per-call facade
   * (ctx.getCapabilityTools), and plan mode refuses writes there before any
   * confirmation card.
   */
  allowPoloCapabilities = false;
  /**
   * POO-533 (B1): the sub-activity event seam. The delegate coordinator
   * emits the brain's tool_start/tool_result events ONLY through this hook;
   * it MUST NOT call SessionManager.sendEvent directly (that pushes the
   * renderer without persisting — the jsonl would lose every sub-step).
   * PiAgent/ClaudeAgent implement it with `this.eventQueue.enqueue(...)` so
   * the events ride the SAME queue into processEvent (persist + forward).
   * Default null = brains run without sub-activity persistence (tests, and
   * any backend that has not wired the seam yet).
   */
  emitDelegateSubactivity: ((event: import('./delegate/contract.ts').DelegateSubactivityEvent) => void) | null = null;
  /**
   * POO-533: the delegate execution entry — resolves the tier, applies the
   * budget gate, runs the brain via the backend transport, and settles. The
   * coordinator lives in server-core; the backend exposes this hook so the
   * session-tool execution branch stays in shared. Null = delegate not
   * available on this backend (tool should not be visible either).
   */
  runDelegate: ((input: Record<string, unknown>, ctx: { sessionId: string; turnId: string; parentToolUseId: string; permissionMode?: PermissionMode; planMode?: boolean }) => Promise<import('./delegate/contract.ts').DelegateToolResult>) | null = null;
  /**
   * POO-533: the brain's tool-execution route — the session layer stamps the
   * coordinator's handleToolRequest here so a worker's
   * `delegate_tool_request` reaches the main-process executor (whitelist
   * re-judged + facades). Null = brains cannot execute tools (fail closed).
   */
  onDelegateToolRequest: ((req: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ content: string; isError: boolean }>) | null = null;
  /**
   * POO-533（审查阻塞 8）：迟到的 delegate_result（run 已超时/取消结算）
   * 补记账钩子——会话层把它 stamp 到协调器的 recordLateResult，用量不丢。
   * POO-609（C2 审查 R1）：迟到的 toolCalls（按尝试计数）同样带出——取消/
   * 超时先结算的 run 不丢工具留痕。
   */
  onDelegateLateResult: ((runId: string, result: { usage?: import('./delegate/contract.ts').DelegateUsage; model?: string; toolCalls?: import('./delegate/contract.ts').DelegateToolCallCounts }) => void) | null = null;
  /**
   * POO-196: host-injected per-call re-authorized project context facade
   * factory (from {@link BackendConfig.getProjectContext}). server-core owns
   * the HandlerDeps; shared backends only see this factory and never import
   * server-core. Null/absent = the tools' backing facade never resolves and
   * the handlers fail closed.
   */
  protected readonly getProjectContext: (() => import('@polo-ai/session-tools-core').ProjectContextFacade | null) | null;
  /**
   * POO-450 (U6): host-injected per-call re-authorized file-edit facade
   * factory (from {@link BackendConfig.getFileEditAt}). Same fail-closed
   * discipline as {@link getProjectContext}: shared backends only see the
   * factory; null/absent = the file-editor handlers fail closed.
   */
  protected readonly getFileEditAt: (() => import('@polo-ai/session-tools-core').FileEditAtFacade | null) | null;
  /**
   * POO-486 U2: host-injected per-call re-authorized connector facade
   * factory (from {@link BackendConfig.getConnectorTools}). Same fail-closed
   * discipline as {@link getProjectContext}: shared backends only see the
   * factory; null/absent = the connector_* handlers fail closed.
   */
  protected readonly getConnectorTools: (() => import('@polo-ai/session-tools-core').ConnectorToolsFacade | null) | null;
  /**
   * POO-667 C0 (wired by POO-673 C1 / C7-D1): host-injected per-call
   * re-authorized capability facade factory (from
   * {@link BackendConfig.getCapabilityTools}). Same fail-closed discipline:
   * null/absent = the 13 capability_* handlers fail closed with plain words.
   */
  protected readonly getCapabilityTools: (() => import('@polo-ai/session-tools-core').CapabilityToolsFacade | null) | null;
  /**
   * POO-260 U-C6: host-injected per-call re-authorized personal-memory
   * channel facade factory (from {@link BackendConfig.getPersonalMemoryChannel}).
   * Same fail-closed discipline as {@link getProjectContext}: null/absent =
   * the memory channel is not effective and the handlers keep legacy behavior.
   */
  protected readonly getPersonalMemoryChannel: (() => import('@polo-ai/session-tools-core').PersonalMemoryChannelFacade | null) | null;
  /**
   * The processing generation of the turn whose events this agent is
   * currently processing. Injected by the SessionManager at every turn start
   * (and after agent creation) so tool-call callbacks can carry their
   * issuing turn's generation instead of reading the CURRENT one at late
   * execution time.
   */
  protected sessionTurnGeneration = 0;

  /** Called by the SessionManager when a turn claims a new generation. */
  setSessionTurnGeneration(generation: number): void {
    this.sessionTurnGeneration = generation;
  }

  // ============================================================
  // POO-365 local file access scope guard (agent-side state)
  // ============================================================

  /**
   * POO-365: bind the invocation source of the turn that is actually
   * starting. Called by the SessionManager at every turn-source application
   * (and after agent creation). `null` restores the fail-closed default.
   */
  setCurrentTurnInvocationSource(source: InvocationSource | null): void {
    this.currentTurnInvocationSource = source;
  }

  /**
   * POO-365: inject the session's own project dir under `~/Polo/项目文件`.
   * Resolved by the main process; `null` clears it.
   */
  setLocalAccessProjectDir(path: string | null): void {
    this.localAccessProjectDir = path;
  }

  /**
   * POO-365 (rule 08): attach the session-lived folder memory so "Always
   * Allow" on a folder card survives mid-session agent rebuilds.
   */
  attachSessionFolderMemory(memory: FolderMemory): void {
    this.permissionManager.attachFolderMemory(memory);
  }

  /**
   * POO-425 (rule 05): bind the scope the persistent 「始终允许」 grants
   * belong to (project = space+project, else workspace). Called by the
   * SessionManager; `null` disables persistent memory.
   */
  setRememberedGrantScope(scope: RememberedGrantScope | null): void {
    this.rememberedGrantScope = scope;
  }

  /**
   * POO-425 (U6 cleanup): the bound persistent-grant scope for subclass use
   * (`respondToPermission` → `applyPermissionDecision`), replacing the
   * structural private-field read. `undefined` = no scope bound.
   */
  protected getRememberedGrantScope(): RememberedGrantScope | undefined {
    return this.rememberedGrantScope ?? undefined;
  }

  /**
   * POO-365 (rule 01): whether the CURRENT turn is human-authored
   * (desktop / messaging / automation — automation prompts are human-written).
   * Internal and spawn_session-originated turns are not.
   */
  protected isHumanAuthoredTurn(): boolean {
    return (
      this.currentTurnInvocationSource === 'desktop'
      || this.currentTurnInvocationSource === 'messaging'
      || this.currentTurnInvocationSource === 'automation'
    );
  }

  /**
   * POO-425 (rule 10): push a human-authored message into the ring buffer the
   * literal-path designation consults. The raw `message` argument only —
   * never the system-assembled effective message. Long messages are
   * truncated; the buffer holds the last RECENT_USER_MESSAGE_LIMIT entries.
   */
  private noteRecentUserMessage(message: string): void {
    if (!message) return;
    const entry = message.length > RECENT_USER_MESSAGE_MAX_CHARS
      ? message.slice(0, RECENT_USER_MESSAGE_MAX_CHARS)
      : message;
    this.recentUserMessages.push(entry);
    if (this.recentUserMessages.length > RECENT_USER_MESSAGE_LIMIT) {
      this.recentUserMessages.splice(0, this.recentUserMessages.length - RECENT_USER_MESSAGE_LIMIT);
    }
  }

  /**
   * POO-425: lazily build the session-held designation cache (a
   * `prepareContext` result). The classifier passes it back on every call so
   * message normalization is memoized across turns.
   */
  private ensureDesignationCache(): PreparedDesignationContext {
    if (!this.designationCache) {
      let home = '';
      try {
        home = homedir();
      } catch {
        home = '';
      }
      const platform: 'darwin' | 'win32' | 'linux' =
        process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin';
      let homeReal: string | undefined;
      if (home) {
        try {
          const real = realpathSync(home);
          if (real && real !== home) homeReal = real;
        } catch {
          homeReal = undefined;
        }
      }
      this.designationCache = prepareContext(
        { platform, home, ...(homeReal ? { homeReal } : {}), texts: [], structuralRoots: [] },
        { looseAncestors: defaultLooseAncestors({ platform, home }) },
      );
    }
    return this.designationCache;
  }

  /**
   * POO-365 (rule 01) / POO-425 (rule 10): the human-turn hook. The message's
   * literal paths are no longer tokenized — the message itself joins the
   * recent-messages ring buffer and the classifier does the lexical
   * containment check at tool-call time. Only the attachments' structured
   * locations (original + session copy; a folder attachment designates the
   * whole folder) join the designation store. Never called for internal /
   * spawn_session turns.
   */
  protected collectTurnDesignations(message: string, attachments?: FileAttachment[]): void {
    // A new human turn starts: last turn's 「允许一次」 allowances end with it.
    this.turnRememberedFolders = [];
    this.noteRecentUserMessage(message);
    this.ensureDesignationCache();
    for (const attachment of attachments ?? []) {
      const candidates = [attachment.path, attachment.storedPath];
      for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim()) {
          this.designatedPaths.add(candidate);
        }
      }
    }
  }

  /**
   * POO-365 (rule 04 / LAS-25): feed a Bash command that is about to (or was
   * approved to) execute through the classifier's cd-derivation so the
   * session's last-`cd` base carries across calls. In-command `cd` chaining
   * is tracked inside one classifyBashCommand pass; only the FINAL target
   * crosses calls.
   */
  protected noteBashCommandForScopeGuard(command: string): void {
    if (!command || typeof command !== 'string') return;
    const target = deriveLastCdTarget(command, {
      sessionDir: this.resolveSessionDir(),
      workingDirectory: this.workingDirectory,
    });
    if (target) {
      this.sessionLastCdTarget = target;
      this.debug(`Scope guard: session last-cd target → ${target}`);
    }
  }

  /**
   * POO-425 (real-client e2e): 「允许一次」 on a location card — remember
   * its roots for the rest of the current turn (see `turnRememberedFolders`).
   */
  protected rememberFoldersForTurn(folderKeys: readonly string[]): void {
    for (const key of folderKeys) {
      if (typeof key === 'string' && key.trim() && !this.turnRememberedFolders.includes(key)) {
        this.turnRememberedFolders.push(key);
      }
    }
  }

  /**
   * POO-365/POO-425: assemble the pipeline's scope context. The recent-user-
   * message ring buffer and the designation cache feed the literal-path
   * designation; the session folder memory and the persistent grant scope
   * are attached ONLY when the session is attended (rule 06 — unattended
   * sessions consult no memory at all).
   */
  protected buildLocalAccessGuardInput(): LocalAccessGuardInput {
    const humanTurn = this.isHumanAuthoredTurn();
    const attended = this.allowLocalFolderAsking === true;
    return {
      sessionDir: this.resolveSessionDir(),
      projectLocalDir: this.localAccessProjectDir ?? undefined,
      designatedPaths: this.designatedPaths,
      rememberedFolders: attended
        ? { has: (folderKey: string) => this.permissionManager.isFolderRemembered(folderKey) }
        : undefined,
      attachmentPaths: humanTurn ? this.currentTurnAttachmentPaths : [],
      lastCdTarget: this.sessionLastCdTarget,
      recentUserMessages: this.recentUserMessages.length > 0 ? [...this.recentUserMessages] : undefined,
      designationCache: this.designationCache ?? undefined,
      rememberedGrantScope: attended ? this.rememberedGrantScope : null,
      // POO-425 (review r3 裁决): 「允许一次」= 本轮（人类发起的）回复结束。
      // 内部续跑轮（compact / 自动续跑等非人类轮）不读取残留的本轮记忆——
      // 与上面的 attachmentPaths 用同一个 isHumanAuthoredTurn() 门。只门控
      // 本轮记忆这一个字段：会话记忆（rememberedFolders）与项目记忆
      // （rememberedGrantScope）的既有行为不变。
      turnRememberedFolders:
        humanTurn && attended && this.turnRememberedFolders.length > 0 ? [...this.turnRememberedFolders] : undefined,
      allowAskingUser: this.allowLocalFolderAsking,
    };
  }

  /**
   * POO-349 U2b/U3: whether this backend supports the context-on-demand flow
   * (on-demand session-tool loading via `load_tools`, the `<tool_catalog>`
   * system-prompt block, and `prompt.activeSessionTools` header filtering).
   * Only the Pi backend overrides this — gated on the contextOnDemand switch
   * and a Pi API the interceptor supports — so every other backend keeps the
   * default false and its turns are byte-for-byte unchanged.
   */
  protected supportsOnDemandContext(): boolean {
    return false;
  }

  /**
   * LIVE-TURN SIGNAL (chat-start reservation): the SessionManager arms this
   * right before the query is entered; the backend fires it at the exact
   * point its per-turn abort state is installed (Claude: the query's
   * AbortController; Pi: the subprocess turn handle after the state reset).
   * A deletion declaration waits on this signal — forceAbort must never hit
   * a not-yet-created/already-reset abort state.
   */
  private turnQueryLiveSignal: (() => void) | null = null;

  setTurnQueryLiveSignal(signal: () => void): void {
    this.turnQueryLiveSignal = signal;
  }

  protected signalTurnQueryLive(): void {
    const signal = this.turnQueryLiveSignal;
    this.turnQueryLiveSignal = null;
    signal?.();
  }
  onSourceChange: SourceChangeCallback | null = null;
  onSourcesListChange: ((sources: LoadedSource[]) => void) | null = null;
  onConfigValidationError: ((file: string, errors: string[]) => void) | null = null;
  onPermissionModeChange: ((mode: PermissionMode) => void) | null = null;
  onDebug: ((message: string) => void) | null = null;
  onSourceActivationRequest: SourceActivationCallback | null = null;
  onUsageUpdate: ((update: UsageUpdate) => void) | null = null;
  onBackendAuthRequired: ((reason: string) => void) | null = null;
  onSpawnSession: ((request: SpawnSessionRequest) => Promise<SpawnSessionResult>) | null = null;

  // ============================================================
  // Constructor
  // ============================================================

  constructor(config: BackendConfig, defaultModel: string, contextWindow?: number) {
    this.config = config;
    // Use session's workingDirectory if set (user-changeable), fallback to workspace root
    this.workingDirectory = config.session?.workingDirectory ?? config.workspace.rootPath ?? process.cwd();
    this._sessionId = config.session?.id || `agent-${Date.now()}`;
    this._model = config.model || defaultModel;
    this._thinkingLevel = normalizeThinkingLevel(config.thinkingLevel) ?? DEFAULT_THINKING_LEVEL;
    // POO-196: the facade factory is host-injected construction input — the
    // backend never constructs one itself (fail closed when absent).
    this.getProjectContext = config.getProjectContext ?? null;
    // POO-450 (U6): the file-edit facade factory — same host-injected,
    // fail-closed discipline as getProjectContext.
    this.getFileEditAt = config.getFileEditAt ?? null;
    // POO-486 U2: the connector facade factory — same host-injected,
    // fail-closed discipline as getProjectContext.
    this.getConnectorTools = config.getConnectorTools ?? null;
    // POO-667 C0 (C7-D1): the capability facade factory — same host-injected,
    // fail-closed discipline as getConnectorTools.
    this.getCapabilityTools = config.getCapabilityTools ?? null;
    // POO-260 U-C6: the personal-memory channel facade factory — same
    // host-injected, fail-closed discipline as getProjectContext.
    this.getPersonalMemoryChannel = config.getPersonalMemoryChannel ?? null;

    // Initialize core modules
    // PermissionManager: handles permission evaluation, mode management, and command whitelisting
    // POO-205 C5: plans/data live INSIDE the session's actual store directory
    // (config.sessionDir when the host sends one — a project session's store
    // — else the legacy workspace-root layout, unchanged for personal spaces).
    const constructorSessionDir = this.resolveSessionDir();
    this.permissionManager = new PermissionManager({
      workspaceId: config.workspace.id,
      sessionId: this._sessionId,
      workingDirectory: this.workingDirectory,
      plansFolderPath: constructorSessionDir
        ? join(constructorSessionDir, 'plans')
        : this.sessionStorage.getPlansPath(config.workspace.rootPath, this._sessionId),
      dataFolderPath: constructorSessionDir
        ? join(constructorSessionDir, 'data')
        : this.sessionStorage.getDataPath(config.workspace.rootPath, this._sessionId),
    });

    // SourceManager: tracks active/inactive sources and formats state for context injection
    this.sourceManager = new SourceManager({
      onDebug: (msg) => this.debug(msg),
    });

    // PromptBuilder: builds context blocks for user messages
    this.promptBuilder = new PromptBuilder({
      workspace: config.workspace,
      session: config.session,
      // POO-380 (rule 04): the <working_directory> fallback resolves through
      // the session's ACTUAL store directory (project sessions), not the
      // legacy workspace-root composition. resolveSessionDir() itself is
      // untouched — this only hands the host-sent field to the prompt layer.
      // Backends whose constructor drops sessionDir (Claude today) keep the
      // legacy fallback until the forward lands (follow-up card).
      sessionDir: config.sessionDir,
      sessionStorage: this.sessionStorage,
      debugMode: config.debugMode,
      systemPromptPreset: config.systemPromptPreset,
      isHeadless: config.isHeadless,
    });

    // PathProcessor: expands ~ and normalizes paths
    this.pathProcessor = new PathProcessor();

    // UsageTracker: token usage and context window tracking
    this.usageTracker = new UsageTracker({
      contextWindow,
      onUsageUpdate: (update) => this.onUsageUpdate?.(update),
      onDebug: (msg) => this.debug(msg),
    });

    // PrerequisiteManager: blocks source tool calls until guide.md is read
    this.prerequisiteManager = new PrerequisiteManager({
      workspaceRootPath: config.workspace.rootPath,
      onDebug: (msg) => this.debug(msg),
    });

    // AutomationSystem: workspace-level automations from automations.json
    this.automationSystem = config.automationSystem;
  }

  // ============================================================
  // Config Watcher Management
  // ============================================================

  /**
   * Start the config file watcher for hot-reloading changes.
   * Called by subclass constructor in non-headless mode.
   */
  protected startConfigWatcher(): void {
    if (this.configWatcherManager) {
      return; // Already running
    }
    if (this.config.skipConfigWatcher) {
      this.debug('Config watching skipped (managed by server)');
      return;
    }

    const callbacks: ConfigWatcherManagerCallbacks = {
      onSourceChange: (slug, source) => {
        this.debug(`Source changed: ${slug} ${source ? 'updated' : 'deleted'}`);
        this.onSourceChange?.(slug, source);
      },
      onSourcesListChange: (sources) => {
        this.debug(`Sources list changed: ${sources.length} sources`);
        this.onSourcesListChange?.(sources);
      },
      onValidationError: (file, errors) => {
        this.debug(`Config validation error: ${file}`);
        this.onConfigValidationError?.(file, errors);
      },
    };

    this.configWatcherManager = new ConfigWatcherManager(
      {
        workspaceRootPath: this.config.workspace.rootPath,
        isHeadless: this.config.isHeadless,
        onDebug: (msg) => this.debug(msg),
      },
      callbacks
    );
    this.configWatcherManager.start();
    this.debug('Config watcher started');
  }

  /**
   * Stop the config file watcher.
   */
  protected stopConfigWatcher(): void {
    if (this.configWatcherManager) {
      this.configWatcherManager.stop();
      this.configWatcherManager = null;
      this.debug('Config watcher stopped');
    }
  }

  // ============================================================
  // Debug Logging (protected for subclass override)
  // ============================================================

  /**
   * Log a debug message. Override in subclass to add prefix.
   */
  protected debug(message: string): void {
    this.onDebug?.(message);
  }

  /**
   * Fire an automation agent event (from automations.json) via AutomationSystem.
   * Catches all errors — automations must never break the agent flow.
   *
   * Non-Claude backends call this directly. ClaudeAgent uses SDK's buildSdkHooks() instead.
   *
   * @param signal - Optional AbortSignal for cancelling automation execution on abort
   */
  protected async emitAutomationEvent(event: AutomationAgentEvent, input: SdkAutomationInput, signal?: AbortSignal): Promise<void> {
    try {
      await this.automationSystem?.executeAgentEvent(event, input, signal);
    } catch (err) {
      this.debug(`Automation event ${event} failed: ${err}`);
    }
  }

  // ============================================================
  // Model & Thinking Configuration (AgentBackend interface)
  // ============================================================

  getModel(): string {
    return this._model;
  }

  setModel(model: string): void {
    this._model = model;
  }

  getThinkingLevel(): ThinkingLevel {
    return this._thinkingLevel;
  }

  setThinkingLevel(level: ThinkingLevel): void {
    this._thinkingLevel = level;
    this.debug(`Thinking level set to: ${level}`);
  }

  // ============================================================
  // Permission Mode (delegated to PermissionManager)
  // ============================================================

  getPermissionMode(): PermissionMode {
    return this.permissionManager.getPermissionMode();
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionManager.setPermissionMode(mode);
    this.onPermissionModeChange?.(mode);
  }

  // ============================================================
  // Workspace & Session (AgentBackend interface)
  // ============================================================

  getWorkspace(): Workspace {
    return this.config.workspace;
  }

  setWorkspace(workspace: Workspace): void {
    this.config.workspace = workspace;
    // Subclasses should clear session-specific state
  }

  getSessionId(): string | null {
    return this._sessionId;
  }

  setSessionId(sessionId: string | null): void {
    this._sessionId = sessionId || `agent-${Date.now()}`;
  }

  /**
   * Clear conversation history and start fresh.
   * Subclasses should override to clear provider-specific state.
   */
  clearHistory(): void {
    this.usageTracker.reset();
    this.prerequisiteManager.resetReadState();
    this.debug('History cleared');
  }

  /**
   * Reset prerequisite read state (e.g., on context compaction).
   * After compaction the LLM no longer has guide content in context,
   * so it must re-read before using source tools.
   * Also resets seen sources so guide paths re-appear in source introductions.
   */
  resetPrerequisiteState(): void {
    this.prerequisiteManager.resetReadState();
    this.sourceManager.resetSeenSources();
  }

  /**
   * Update the working directory.
   * Also updates PermissionManager and persists to session config.
   */
  updateWorkingDirectory(path: string): void {
    this.workingDirectory = path;
    // Persist to session config for storage and consistency with ClaudeAgent
    if (this.config.session) {
      this.config.session.workingDirectory = path;
    }
    this.permissionManager.updateWorkingDirectory(path);
    this.debug(`Working directory updated: ${path}`);
  }

  /**
   * Update the SDK cwd (used for transcript storage location).
   *
   * This should only be called when it's safe to update - i.e., before any
   * SDK interaction has occurred. The SessionManager checks this condition
   * before calling this method.
   *
   * This updates the session config so the agent uses the new path for
   * SDK operations going forward.
   */
  updateSdkCwd(path: string): void {
    if (this.config.session) {
      this.config.session.sdkCwd = path;
    }
    this.debug(`SDK cwd updated: ${path}`);
  }

  // ============================================================
  // Source Management (delegated to SourceManager)
  // ============================================================

  /**
   * Set the MCP server configurations for sources.
   * Called by facade when sources are activated/deactivated.
   *
   * Subclasses may override to handle provider-specific MCP setup.
   */
  async setSourceServers(
    mcpServers: Record<string, SdkMcpServerConfig>,
    apiServers: Record<string, unknown>,
    intendedSlugs?: string[]
  ): Promise<void> {
    // Update SourceManager state (common tracking)
    this.sourceManager.updateActiveState(
      Object.keys(mcpServers),
      Object.keys(apiServers),
      intendedSlugs
    );

    // Sync the centralized MCP client pool (if available)
    // Both MCP sources and API sources are routed through the pool.
    if (this.config.mcpPool) {
      try {
        await this.config.mcpPool.sync(mcpServers, apiServers as Record<string, ApiServerConfig>);
      } catch (err) {
        this.debug(`Failed to sync MCP pool: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  getActiveSourceSlugs(): string[] {
    return Array.from(this.sourceManager.getIntendedSlugs());
  }

  getAllSources(): LoadedSource[] {
    return this.sourceManager.getAllSources();
  }

  /**
   * Set all sources (for context injection).
   * Uses SourceManager for state tracking.
   */
  setAllSources(sources: LoadedSource[]): void {
    this.sourceManager.setAllSources(sources);
  }

  /**
   * Mark a source as unseen (will show introduction text again).
   */
  markSourceUnseen(sourceSlug: string): void {
    this.sourceManager.markSourceUnseen(sourceSlug);
  }

  /**
   * Check if a source server is currently active.
   */
  isSourceServerActive(serverName: string): boolean {
    return this.sourceManager.isSourceActive(serverName);
  }

  /**
   * Get the set of active source server names.
   */
  getActiveSourceServerNames(): Set<string> {
    return new Set(this.sourceManager.getActiveSlugs());
  }

  /**
   * Set temporary clarifications for context injection.
   * These are injected into prompts but not yet persisted.
   */
  setTemporaryClarifications(text: string | null): void {
    this.temporaryClarifications = text;
  }

  // ============================================================
  // Manager Accessors (for advanced queries)
  // ============================================================

  /**
   * Get SourceManager for advanced source state queries.
   */
  getSourceManager(): SourceManager {
    return this.sourceManager;
  }

  /**
   * Get PermissionManager for advanced permission queries.
   */
  getPermissionManager(): PermissionManager {
    return this.permissionManager;
  }

  /**
   * Get PromptBuilder for context building.
   */
  getPromptBuilder(): PromptBuilder {
    return this.promptBuilder;
  }

  // ============================================================
  // Mini Agent Mode (centralized for all backends)
  // ============================================================

  /**
   * Check if running in mini agent mode.
   * Centralized detection used by all backends.
   */
  isMiniAgent(): boolean {
    return this.config.systemPromptPreset === 'mini';
  }

  /**
   * Get mini agent configuration for provider-specific application.
   * Returns centralized config that each backend interprets appropriately:
   * - ClaudeAgent: Uses tools array, mcpServers filter, maxThinkingTokens: 0
   * - PiAgent: Applies tool filter + minimizeThinking via runtime config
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

  /**
   * Get the mini agent system prompt.
   * Shared across backends for consistency.
   * Uses workspace root path for config file locations.
   */
  getMiniSystemPrompt(): string {
    return getMiniAgentSystemPrompt(this.config.workspace.rootPath);
  }

  /**
   * Filter MCP servers for mini agent mode.
   * Only includes servers whose keys are in the allowed list.
   *
   * @param servers - Full set of MCP servers
   * @param allowedKeys - Keys to include (from getMiniAgentConfig().mcpServerKeys)
   * @returns Filtered servers object
   */
  filterMcpServersForMiniAgent<T>(
    servers: Record<string, T>,
    allowedKeys: readonly string[]
  ): Record<string, T> {
    const filtered: Record<string, T> = {};
    for (const key of allowedKeys) {
      if (servers[key]) {
        filtered[key] = servers[key];
      }
    }
    return filtered;
  }

  // ============================================================
  // Session Recovery (unified across backends)
  // ============================================================

  /**
   * Build recovery context from previous messages when session resume fails.
   * Called when we detect an empty response or thread not found during resume.
   * Injects previous conversation context so the agent can continue naturally.
   *
   * @returns Formatted string to prepend to the user message, or null if no context available.
   */
  protected buildRecoveryContext(): string | null {
    const messages = this.config.getRecoveryMessages?.();
    if (!messages || messages.length === 0) {
      return null;
    }

    // Format messages as a conversation block the agent can understand
    const formattedMessages = messages
      .map((m) => {
        const role = m.type === 'user' ? 'User' : 'Assistant';
        // Truncate very long messages to avoid bloating context (max ~1000 chars each)
        const content =
          m.content.length > 1000
            ? m.content.slice(0, 1000) + '...[truncated]'
            : m.content;
        return `[${role}]: ${content}`;
      })
      .join('\n\n');

    return `<conversation_recovery>
This session was interrupted and is being restored. Here is the recent conversation context:

${formattedMessages}

Please continue the conversation naturally from where we left off.
</conversation_recovery>

`;
  }

  /**
   * Build one-time branch seed context for sessions branched from an earlier message.
   * Ensures the first turn in the new branch only sees transcript up to the selected branch point.
   */
  protected buildBranchSeedContext(messages?: RecoveryMessage[]): string | null {
    if (!messages || messages.length === 0) return null;

    // Keep seed payload bounded to avoid oversized first-turn prompts.
    const bounded = messages.slice(-24);

    const formattedMessages = bounded
      .map((m) => {
        const role = m.type === 'user' ? 'User' : 'Assistant';
        const content =
          m.content.length > 1200
            ? m.content.slice(0, 1200) + '...[truncated]'
            : m.content;
        return `[${role}]: ${content}`;
      })
      .join('\n\n');

    return `<branch_seed_context>
This is a branched conversation. The context below is the parent transcript up to the selected branch point.
Ignore and do not assume any parent messages that came after this cutoff.

${formattedMessages}
</branch_seed_context>`;
  }

  /**
   * Clear session ID and notify callbacks.
   * Called when session resume fails and we need to start fresh.
   */
  protected clearSessionForRecovery(): void {
    this.config.onSdkSessionIdCleared?.();
    this.debug('Session cleared for recovery');
  }

  // ============================================================
  // Path Helpers
  // ============================================================

  protected get sessionStorage() {
    return this.config.sessionStorage ?? defaultWorkspaceSessionStorage;
  }

  /**
   * POO-205 C5: the session's ACTUAL store directory. The SessionManager
   * derives it from the record's projectId and sends it as config.sessionDir
   * (a project session lives in the project store, never in the legacy
   * workspace root). Absent → legacy `{workspaceRoot}/sessions/{id}` layout,
   * which is also the correct answer for personal-space sessions.
   */
  protected resolveSessionDir(): string | undefined {
    if (this.config.sessionDir) return this.config.sessionDir;
    if (!this._sessionId || !this.config.workspace.rootPath) return undefined;
    return this.sessionStorage.getSessionPath(this.config.workspace.rootPath, this._sessionId);
  }

  /**
   * Get the session storage path for this agent's session.
   * Convenience wrapper around getSessionPath() with null-checking.
   *
   * @returns Session path, or undefined if session/workspace not configured
   */
  protected getSessionStoragePath(): string | undefined {
    if (!this.config.session?.id || !this.config.workspace.rootPath) return undefined;
    return this.sessionStorage.getSessionPath(this.config.workspace.rootPath, this.config.session.id);
  }

  // ============================================================
  // Lifecycle (postInit, applyBridgeUpdates)
  // ============================================================

  /**
   * Post-construction initialization.
   * Default: no-op (auth already handled for Claude/Pi API-key).
   * Override in backends that need post-construction auth injection.
   */
  async postInit(): Promise<PostInitResult> {
    return { authInjected: true };
  }

  /**
   * Apply bridge/config updates mid-session.
   * Default: no-op for backends that don't use bridge-mcp-server (Claude, Pi).
   * Override in Codex/Copilot to regenerate config or write bridge files.
   */
  async applyBridgeUpdates(_context: BridgeUpdateContext): Promise<void> {
    // No-op by default
  }

  /**
   * Ensure branch sessions are backend-ready before first user message.
   * Default implementation is a no-op.
   */
  async ensureBranchReady(): Promise<void> {
    // No-op by default
  }

  // ============================================================
  // Cleanup (common base, subclasses extend)
  // ============================================================

  /**
   * Alias for destroy() for consistency.
   */
  dispose(): void {
    this.destroy();
  }

  /**
   * Base cleanup - clears common resources.
   * Subclasses MUST call super.destroy() and add provider-specific cleanup.
   */
  destroy(): void {
    this.stopConfigWatcher();
    this.permissionManager.clearWhitelists();
    this.sourceManager.resetSeenSources();
    this.usageTracker.reset();
    // POO-425 (rule 10): the designation inputs are session-lived — a rebuilt
    // agent starts with an empty buffer and a fresh designation cache, same
    // as the DesignationStore.
    this.recentUserMessages = [];
    this.turnRememberedFolders = [];
    this.designationCache = null;

    // Disconnect MCP pool to avoid connection leaks
    if (this.config.mcpPool) {
      this.config.mcpPool.disconnectAll().catch(err => {
        this.debug(`Failed to disconnect MCP pool: ${err instanceof Error ? err.message : String(err)}`);
      });
    }

    this.debug('Base agent destroyed');
  }

  // ============================================================
  // Skill Path Resolution (shared across backends)
  // ============================================================

  /**
   * Extract skill mentions from a message and resolve their SKILL.md paths.
   *
   * Parses [skill:slug] or [skill:workspaceId:slug] mentions, resolves the
   * corresponding SKILL.md file paths. Does NOT read the files — the model
   * must read them itself (enforced by PrerequisiteManager).
   *
   * @param message - The user message containing potential skill mentions
   * @returns Object with:
   *   - skillPaths: Map of slug → resolved SKILL.md absolute path
   *   - cleanMessage: Message with mentions stripped, or default directive
   *   - missingSkills: Array of skill slugs that were mentioned but not found
   */
  private canonicalSkillPaths: string[] = [];
  private projectSkillPaths: string[] = [];
  private localSkillsAllowed = true;
  private activeCanonicalSkillPaths: string[] = [];
  private canonicalTurnId: string | null = null;

  /** Capture at the request producer, never after an asynchronous tool wait. */
  protected getCanonicalTurnId(): string | null { return this.canonicalTurnId; }

  /** Runs in both SDK tool hooks, including direct Read/Bash/Skill input. */
  protected async checkCanonicalSkillUse(toolName: string, input: Record<string, unknown>, expectedTurnId: string | null = this.canonicalTurnId): Promise<string | null> {
    try { this.config.assertExecutionCurrent?.(); } catch { return 'CLI_EXECUTION_OWNER_REVOKED'; }
    const stale = () => !!this.config.canonicalSkills && (!expectedTurnId || this.canonicalTurnId !== expectedTurnId);
    if (stale()) return 'Canonical Skill files have no current native authority: the original tool turn is no longer active';
    const paths = new Set(this.activeCanonicalSkillPaths);
    const workingDirectory = this.config.session?.workingDirectory ?? this.workingDirectory;
    const canonicalize = (raw: string): string => {
      let candidate = expandPath(raw, workingDirectory), suffix: string[] = [];
      while (!existsSync(candidate) && dirname(candidate) !== candidate) {
        suffix.unshift(basename(candidate)); candidate = dirname(candidate);
      }
      try { return resolve(realpathSync(candidate), ...suffix); }
      catch { return resolve(candidate, ...suffix); }
    };
    const workspace = canonicalize(this.config.workspace.rootPath);
    const protectedRoot = join(workspace, '.polo', 'canonical-skills');
    const lexicalProtectedRoot = join(resolve(this.config.workspace.rootPath), '.polo', 'canonical-skills');
    const projectSessionsRoot = join(workspace, 'project-sessions');
    const lexicalProjectSessionsRoot = join(resolve(this.config.workspace.rootPath), 'project-sessions');
    const isInsideProjectSkillsRoot = (value: string): boolean => {
      for (const base of [projectSessionsRoot, lexicalProjectSessionsRoot]) {
        const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
        if (!value.startsWith(prefix)) continue;
        const segments = value.slice(prefix.length).split(sep).filter(Boolean);
        if (segments.length >= 2 && segments[1] === 'skills') return true;
      }
      return false;
    };
    const candidates: string[] = [];
    for (const key of ['file_path', 'filePath', 'path']) if (typeof input[key] === 'string') candidates.push(input[key] as string);
    if (Array.isArray(input.paths)) for (const path of input.paths) if (typeof path === 'string') candidates.push(path);
    if (typeof input.command === 'string') {
      const read = parseReadCommand(input.command);
      if (read) candidates.push(read.filePath);
      // Literal paths are normalized too; this is not a shell sandbox or a
      // claim to resolve arbitrary variable/command substitution programs.
      for (const token of input.command.match(/"[^"\n]*"|'[^'\n]*'|[^\s;|&]+/g) ?? []) candidates.push(token.replace(/^['"]|['"]$/g, ''));
    }
    const personalRoots = [join(this.config.workspace.rootPath, 'skills'), this.config.localGlobalSkillsRoot ?? GLOBAL_AGENT_SKILLS_DIR,
      join(workingDirectory, PROJECT_AGENT_SKILLS_DIR)];
    const privateRoots = personalRoots.flatMap(root => [resolve(root), canonicalize(root)]);
    for (const candidate of candidates) {
      const path = canonicalize(candidate);
      const lexical = resolve(expandPath(candidate, workingDirectory));
      if (!this.localSkillsAllowed && privateRoots.some(root => [path, lexical].some(value => value === root || value.startsWith(`${root}${sep}`)))) return 'Personal and global Skill instructions are unavailable in this ProductSpace';
      if (isInsideProjectSkillsRoot(path) || isInsideProjectSkillsRoot(lexical)) {
        if (/^(?:Write|Edit|MultiEdit)$/.test(toolName)) {
          return 'Project Skill projection files are read-only and cannot be edited through a model tool';
        }
        const allowedProjectSkill = this.projectSkillPaths.some(skillPath => {
          const skill = canonicalize(skillPath), directory = dirname(skill);
          return path === skill || path === directory || path.startsWith(`${directory}${sep}`);
        });
        if (!allowedProjectSkill) {
          return 'Project Skill projection files have no current turn authority';
        }
      }
      const inside = (value: string) => [protectedRoot, lexicalProtectedRoot].some(root => value === root || value.startsWith(`${root}${sep}`));
      if (!inside(path) && !inside(lexical)) continue;
      if (/^(?:Write|Edit|MultiEdit)$/.test(toolName)) return 'Canonical Skill native instruction files are managed and cannot be edited through a model tool';
      const exact = this.canonicalSkillPaths.find(skillPath => {
        const skill = canonicalize(skillPath), directory = dirname(skill);
        return path === skill || path === directory || path.startsWith(`${directory}${sep}`);
      });
      if (!exact) return 'Canonical Skill files have no current native authority';
      paths.add(exact);
    }
    let canonicalPluginRequest = false;
    if (toolName === 'Skill') {
      const slug = typeof input.skill === 'string' ? input.skill : typeof input.name === 'string' ? input.name : '';
      const bareSlug = slug.split(':').pop() ?? '';
      const projectSkillPath = bareSlug
        ? this.projectSkillPaths.find(skillPath => basename(dirname(skillPath)) === bareSlug)
        : undefined;
      if (projectSkillPath) {
        return `Project Skills use the existing Read-before-execute path. Read ${projectSkillPath} instead of the SDK plugin Skill tool.`;
      }
      if (slug && !this.localSkillsAllowed && !slug.includes('canonical-')) return 'Personal and global Skills are unavailable in this ProductSpace';
      if (slug.includes('canonical-')) {
        canonicalPluginRequest = true;
        const path = this.canonicalSkillPaths.find(path => path.includes(slug.split(':').pop()!.replace(/^canonical-/, '')));
        if (!path) return 'Canonical Skill has no current native authority';
        paths.add(path);
      }
    }
    if (paths.size === 0) return null;
    if (!this.config.canonicalSkills || !this.canonicalTurnId) return 'Canonical Skill permission authority is unavailable outside an active turn';
    try {
      await this.config.canonicalSkills.authorize([...paths], expectedTurnId!);
      if (stale()) return 'The original tool turn is no longer active';
      // A model can discover and Read instructions without an explicit user
      // mention. Once admitted, that Skill participates in this original
      // turn and must be reauthorized before every subsequent tool action.
      this.activeCanonicalSkillPaths = [...new Set([...this.activeCanonicalSkillPaths, ...paths])];
      return canonicalPluginRequest ? `Canonical Skills use the existing Read-before-execute path. Read ${[...paths].join(', ')} instead of the SDK plugin Skill tool.` : null;
    }
    catch { return 'Canonical Skill is unavailable for this account, ProductSpace or current version'; }
  }

  protected extractSkillPaths(message: string, canonical: import('../skills/types.ts').LoadedSkill[] = [], allowLocal = true, bundledSkills?: import('../skills/types.ts').LoadedSkill[]): {
    skillPaths: Map<string, string>;
    cleanMessage: string;
    missingSkills: string[];
  } {
    const workspaceRoot = this.config.workspace?.rootPath ?? this.workingDirectory;
    const projectRoot = this.config.session?.workingDirectory;
    // Bundled app skills stay discoverable in every ProductSpace; allowLocal
    // keeps hiding only the personal global/workspace/project legacy roots.
    // loadAllSkills already contains the bundled tier when local skills are
    // allowed, so only the restricted branch loads it separately here (the
    // caller may hand in an already-loaded list so a turn reads it once).
    const baseSkills = allowLocal
      ? loadAllSkills(workspaceRoot, projectRoot, this.config.localGlobalSkillsRoot)
      : bundledSkills ?? loadBundledSkills();
    // POO-253: same-slug project skills take precedence over bundled skills.
    const projectSlugs = new Set(canonical.filter(s => Boolean(s.projectSkill)).map(s => s.slug));
    const skills = [...(projectSlugs.size > 0 ? baseSkills.filter(s => !projectSlugs.has(s.slug)) : baseSkills), ...canonical];
    const skillSlugs = skills.map(s => s.slug);

    this.debug(`[extractSkillPaths] Available skills: ${skillSlugs.join(', ')}`);

    const parsed = parseMentions(message, skillSlugs, []);
    this.debug(`[extractSkillPaths] Parsed skills: ${JSON.stringify(parsed.skills)}`);
    if (parsed.invalidSkills && parsed.invalidSkills.length > 0) {
      this.debug(`[extractSkillPaths] Invalid skills: ${JSON.stringify(parsed.invalidSkills)}`);
    }

    // Resolve SKILL.md paths for matched skills
    const skillPaths = new Map<string, string>();
    for (const slug of parsed.skills) {
      const skill = skills.find(s => s.slug === slug);
      if (skill) {
        const skillMdPath = join(skill.path, 'SKILL.md');
        if (existsSync(skillMdPath)) {
          skillPaths.set(slug, skillMdPath);
          this.debug(`[extractSkillPaths] Resolved skill ${slug} → ${skillMdPath}`);
        } else {
          this.debug(`[extractSkillPaths] SKILL.md not found: ${skillMdPath}`);
        }
      }
    }

    // Resolve mentions to semantic markers (like file mentions) instead of stripping them.
    // This preserves sentence structure: "find the bug in [skill:datadog-api]"
    // becomes "find the bug in [Mentioned skill: Datadog API (slug: datadog-api)]"
    const skillNames = new Map(skills.map(s => [s.slug, s.metadata.name]));
    const withSkills = resolveSkillMentions(message, skillNames);
    const withSources = resolveSourceMentions(withSkills);
    const workDir = this.config.session?.workingDirectory ?? this.workingDirectory;
    const resolved = resolveFileMentions(withSources, workDir).trim();

    // If user sent only skill mentions with no other text, add a directive
    const cleanMessage = (!resolved && skillPaths.size > 0)
      ? 'Follow the skill instructions from the files listed above.'
      : resolved;

    this.debug(`[extractSkillPaths] Clean message: "${cleanMessage.slice(0, 100)}...", skills: ${skillPaths.size}`);

    return {
      skillPaths,
      cleanMessage,
      missingSkills: parsed.invalidSkills || []
    };
  }

  /**
   * Format a directive telling the model to read skill SKILL.md files before proceeding.
   * Called from chat() — all agents get the same directive prepended to their message.
   */
  protected formatSkillDirective(skillPaths: Map<string, string>): string {
    if (skillPaths.size === 0) return '';
    const pathList = [...skillPaths.entries()]
      .map(([slug, path]) => `- ${path} (skill: ${slug})`)
      .join('\n');
    return `Before proceeding with the user's request, you MUST read the following skill instruction files using the Read tool or \`cat\` via Bash:\n${pathList}\n\nDo not take any other action until you have read these files.`;
  }

  // ============================================================
  // Chat entry point (template method)
  // ============================================================

  /**
   * Send a message and stream back events.
   * Validates skill mentions, registers prerequisites, prepends read directive,
   * then delegates to chatImpl. All skill logic is handled here — chatImpl
   * never sees skill paths.
   */
  async *chat(
    message: string,
    attachments?: FileAttachment[],
    options?: ChatOptions
  ): AsyncGenerator<AgentEvent> {
    if (this.canonicalTurnId) { yield { type: 'error', message: 'An existing turn is still active' }; yield { type: 'complete' }; return; }
    const turnId = randomUUID();
    this.canonicalTurnId = turnId;
    try {
    // POO-365 (rule 01): only HUMAN turns designate. The raw `message`
    // argument (never the system-assembled effectiveMessage with branch
    // seeds / migration summaries) and the attachments' original + session
    // copy locations (a folder attachment is the whole folder) join the
    // session's designation store; the guard reads it at tool-call time.
    // Internal / spawn_session turns leave both untouched.
    if (this.isHumanAuthoredTurn()) {
      this.currentTurnAttachmentPaths = (attachments ?? [])
        .flatMap(a => [a.path, a.storedPath])
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
      this.collectTurnDesignations(message, attachments);
    } else {
      this.currentTurnAttachmentPaths = [];
    }
    const canonical = await this.config.canonicalSkills?.load(turnId).catch(() => []) ?? [];
    this.canonicalSkillPaths = canonical.filter(skill => !skill.projectSkill).map(skill => join(skill.path, 'SKILL.md'));
    this.projectSkillPaths = canonical.filter(skill => Boolean(skill.projectSkill)).map(skill => join(skill.path, 'SKILL.md'));
    const allowLocal = this.config.canonicalSkills ? await this.config.canonicalSkills.allowLocalSkills?.().catch(() => false) ?? false : true;
    this.localSkillsAllowed = allowLocal;
    // One bundled read per turn, shared by mention resolution and discovery.
    const bundledSkills = allowLocal ? undefined : loadBundledSkills();
    const satisfiedSkillSlugs = new Set(options?.satisfiedSkillSlugs ?? []);
    const { skillPaths, cleanMessage, missingSkills } = this.extractSkillPaths(message, canonical, allowLocal, bundledSkills);
    // POO-293: slugs whose SKILL.md body the server already inlined into this
    // turn's message skip the read-first path — no prerequisite and no
    // directive — while the mention rewrite and turn authorization above stay
    // untouched. Skills that fall back to the original path (not satisfied,
    // or inlined but dropped past the total byte ceiling) behave as before.
    const directiveSkillPaths = new Map([...skillPaths].filter(([slug]) => !satisfiedSkillSlugs.has(slug)));
    this.activeCanonicalSkillPaths = [...skillPaths.values()].filter(path => this.canonicalSkillPaths.includes(path));
    if (this.activeCanonicalSkillPaths.length) {
      const denied = await this.checkCanonicalSkillUse('Skill', {});
      if (denied) { yield { type: 'error', message: denied }; yield { type: 'complete' }; return; }
    }
    if (missingSkills.length > 0) {
      // POO-293: satisfied slugs are the server's responsibility (their body
      // rode in with the message) — never a local `Skill(s) not found` error.
      // Unavailable slugs (disabled / not found) were already classified and
      // explained to the model inside this turn's message by the server —
      // failing the turn here would keep that explanation from ever reaching
      // it. Plan D2: the turn runs on and the model answers truthfully.
      const unavailableSkillSlugs = new Set(options?.unavailableSkillSlugs ?? []);
      const unresolvedSkills = missingSkills.filter(slug => !satisfiedSkillSlugs.has(slug) && !unavailableSkillSlugs.has(slug));
      if (unresolvedSkills.length > 0) {
        yield { type: 'error', message: `Skill(s) not found: ${unresolvedSkills.join(', ')}` };
        yield { type: 'complete' };
        return;
      }
    }

    // Register skill prerequisites — blocks all tools until SKILL.md files are read.
    if (directiveSkillPaths.size > 0) {
      this.prerequisiteManager.registerSkillPrerequisites([...directiveSkillPaths.values()]);
    }

    // Prepend branch seed context (for seeded branch sessions) and transferred-session summary.
    const branchSeedContext = this.buildBranchSeedContext(this.config.getBranchSeedMessages?.());
    if (branchSeedContext) {
      this.config.markBranchSeedApplied?.();
    }

    const transferredSessionSummary = this.config.getTransferredSessionSummary?.();
    const transferredSessionContext = transferredSessionSummary
      ? buildTransferredSessionContext(transferredSessionSummary)
      : null;
    if (transferredSessionContext) {
      this.config.markTransferredSessionSummaryApplied?.();
    }

    // Prepend read directive to the message so the model reads SKILL.md first.
    const directive = this.formatSkillDirective(directiveSkillPaths);
    // Bundled app Skills are advertised for natural-language discovery in every
    // ProductSpace; canonicalSkillPaths stays canonical-only so bundled reads
    // never consume SkillTurn authorization. In a personal space a same-slug
    // user skill is the reachable version of the bundled concept — advertise
    // that effective entry (and only it, no other global skills) so the
    // discovery readPath never disagrees with mentions and the list RPC. An
    // enterprise space reads the bundled tier directly and inherits nothing.
    // POO-342: with the create-app toggle off the `generate_app` tool is not
    // in the tool list, so this Skill must not be advertised here either —
    // otherwise the model reads it and then explains the missing tool to the
    // user. In a personal space a same-slug user skill is the reachable
    // version of the bundled concept, so the whole concept switches off:
    // filter by slug across both bundled sources. Explicit `$polo-create-app`
    // mentions still resolve — only the advertisement is gated.
    const canvasAllowsCreateApp = isGenerativeUiCanvasEnabled();
    const discoverableBundled = (allowLocal
      ? loadEffectiveBundledSkills(this.config.workspace?.rootPath ?? this.workingDirectory, this.config.session?.workingDirectory, this.config.localGlobalSkillsRoot)
      : bundledSkills!
    ).filter(skill => canvasAllowsCreateApp || skill.slug !== BUNDLED_CREATE_APP_SKILL_SLUG);
    const projectSkillSlugs = new Set(canonical.filter(skill => Boolean(skill.projectSkill)).map(skill => skill.slug));
    const effectiveBundled = projectSkillSlugs.size > 0
      ? discoverableBundled.filter(skill => !projectSkillSlugs.has(skill.slug))
      : discoverableBundled;
    // POO-350 U3: two skill-advertisement flows, split on the backend's
    // context-on-demand support (Pi + switch + supported model ONLY — Claude
    // and non-on-demand Pi keep the legacy path byte-for-byte):
    // - Legacy: the full per-turn <native_skill_discovery> JSON block inside
    //   the message (unchanged output).
    // - On-demand: NO discovery block in the message. The Pi backend builds a
    //   stable, slug-sorted <skill_catalog> into the system prompt's stable
    //   prefix from `options.onDemandSkills`, and THIS turn may carry at most
    //   3 lines of <skill_hints> (only when ≥2 distinct terms matched). The
    //   [skill:slug] explicit-mention directive/authorization path above is
    //   untouched by either flow.
    const effectiveSkills = [...effectiveBundled, ...canonical];
    const attachmentNames = (attachments ?? []).map(file=>file.name);
    const onDemandContextFlow = this.supportsOnDemandContext();
    const discovery = onDemandContextFlow
      ? ''
      : formatCanonicalSkillDiscovery(effectiveSkills,message,attachmentNames,allowLocal);
    const skillHints = onDemandContextFlow
      ? formatSkillHitHints(effectiveSkills, message, attachmentNames)
      : '';
    // POO-293: the server-inlined skill bodies (invokedSkillsContext) ride as
    // their own part AFTER mention parsing — never scanned for mentions, never
    // rewritten, never treated as the turn's user message, and never diluting
    // the discovery window (which reads only the user's message).
    const invokedSkillsContext = options?.invokedSkillsContext?.trim() || null;
    // POO-559 卡 D: the brain-library catalog rides as its own TRAILING part
    // (after the skills context) — never scanned for mentions, never the
    // turn user message, and empty/absent adds zero bytes so turns without
    // library entries stay byte-identical.
    const subAgentCatalog = options?.subAgentCatalog || null;
    const messageParts = [branchSeedContext, transferredSessionContext, discovery, directive, cleanMessage, invokedSkillsContext, skillHints || null, subAgentCatalog].filter(Boolean);
    const effectiveMessage = messageParts.join('\n\n');

    // POO-570 C1 review round-3 R2: the RAW user text is computed at THIS
    // common framing point — base-agent is the one place that knows both the
    // final assembled message and the user's own words, so every backend's
    // frames (branch seed, discovery, read directive, invoked skills, skill
    // hints, sub-agent catalog) are covered by one field, no matter which
    // backend ran. The main process' own rawUserText (sent when ITS frames
    // rode the message) wins — it is the user's text before ALL framing.
    // Otherwise the message THIS call received is the pre-frame form (the
    // same semantics SessionManager uses: raw = the text before this layer
    // appended frames). Nothing framed here and no upstream field → absent
    // key, byte-identical request shape.
    const rawUserText = options?.rawUserText
      ?? (effectiveMessage !== message && message.trim().length > 0 ? message : undefined);

    // POO-349 U2b (review item 2): on-demand tool mention preloading may scan
    // ONLY the user's text and the explicitly triggered skill directive /
    // inlined skill bodies. effectiveMessage additionally carries
    // system-injected blocks — the legacy flow's <native_skill_discovery>
    // advertises bundled Skills whose descriptions name session tools
    // (polo-create-app's description mentions render_ui / generate_app), the
    // U3 flow's <skill_hints> quotes skill descriptions for exactly this
    // reason, and the branch seed / transfer / recovery blocks replay past
    // transcript — so none of those are in the scan list; the texts ride as an
    // explicit chatImpl option (Claude ignores it) and backends additionally
    // strip defensively.
    const mentionScanTexts = [directive, cleanMessage, invokedSkillsContext]
      .filter((text): text is string => Boolean(text));

    // Capture the raw user message for source-activation auto-retry. `cleanMessage`
    // has skill paths stripped but otherwise matches what the user typed — exactly
    // what we want to resend when an activation forces a turn restart.
    this.setCurrentTurnUserMessage(cleanMessage);
    try {
      yield* this.chatImpl(effectiveMessage, attachments, { ...options, mentionScanTexts, onDemandSkills: effectiveSkills, onDemandLocalSkillsAllowed: allowLocal, rawUserText });
    } finally {
      this.setCurrentTurnUserMessage(null);
      this.currentTurnAttachmentPaths = [];
    }
    } finally {
      try { await this.config.canonicalSkills?.finish(turnId); }
      catch { /* The server's bounded expiry remains authoritative after an unavailable finish. */ }
      finally { this.canonicalTurnId = null; this.activeCanonicalSkillPaths = []; this.canonicalSkillPaths = []; this.projectSkillPaths = []; }
    }
  }

  // ============================================================
  // Abstract Methods (provider-specific, must be implemented)
  // ============================================================

  /**
   * Provider-specific chat implementation.
   * Called by chat() after skill validation, prerequisite registration,
   * and directive injection. The message already contains any skill
   * read directives — subclasses don't handle skills at all.
   *
   * @param message - User message (may have skill read directive prepended)
   * @param attachments - File attachments
   * @param options - Chat options (resume, retry, etc.)
   */
  protected abstract chatImpl(
    message: string,
    attachments?: FileAttachment[],
    options?: ChatOptions
  ): AsyncGenerator<AgentEvent>;

  /**
   * Abort current query (user stop or internal abort).
   */
  abstract abort(reason?: string): Promise<void>;

  /**
   * Force abort with specific reason.
   * Used for true hard-stop semantics (user stop, redirect fallback, teardown).
   */
  abstract forceAbort(reason: AbortReason): void;

  /**
   * Interrupt the current turn because control is being handed to the UI.
   *
   * Default implementation delegates to forceAbort(); backends can override
   * when handoff semantics differ from hard abort semantics.
   */
  interruptForHandoff(reason: AbortReason): void {
    this.forceAbort(reason);
  }

  /**
   * Redirect the agent mid-stream. Default: abort and let session layer re-send.
   * Override in backends that support native steering (e.g., Pi's steer()).
   */
  redirect(_message: string): boolean {
    this.forceAbort(AbortReason.Redirect);
    return false;
  }

  // ============================================================
  // POO-205 C7a (R12): live project-context override
  // ============================================================

  /**
   * The admin-proven project snapshot pushed by the session layer on every
   * send (project-context-resolver). When set, it SHADOWS the session
   * config's `projectContext` for system-prompt assembly; `undefined` falls
   * back to the config snapshot. Subclasses read it through
   * {@link effectiveProjectContext} so both the initial value and the
   * mid-session updates come from one place.
   */
  protected projectContextOverride?: { name: string; purpose?: string; instructions?: string };

  /**
   * POO-526: the session's project id, pushed live by the session layer
   * alongside the context snapshot. Kept OUTSIDE {@link projectContextOverride}
   * on purpose — that object is replaced wholesale on every admin edit and
   * would drop the id. The live value shadows the session config's
   * `sessionProjectId` exactly like the context override shadows its snapshot.
   */
  protected sessionProjectIdOverride?: string;

  /**
   * The project context the backend should inject this turn: the live
   * override, else the session config's persisted snapshot — returned
   * together with the session's stable project id (POO-526), which is NOT
   * part of that snapshot for the same replace-wholesale reason.
   */
  protected effectiveProjectContext(): {
    context: { name: string; purpose?: string; instructions?: string } | undefined;
    projectId: string | undefined;
  } {
    return {
      context: this.projectContextOverride ?? this.config.session?.projectContext,
      projectId: this.sessionProjectIdOverride ?? this.config.session?.sessionProjectId,
    };
  }

  /** AgentBackend contract — stores the override for the NEXT system-prompt
   * assembly (both backends rebuild per turn). POO-526: the optional second
   * argument carries the session's project id onto the same live override. */
  updateProjectContext(context: { name: string; purpose?: string; instructions?: string } | undefined, projectId?: string): void {
    this.projectContextOverride = context;
    if (projectId !== undefined) this.sessionProjectIdOverride = projectId;
  }

  // POO-205 C7b (P1-5): enterprise sessions never read personal scope
  // ============================================================

  /**
   * Whether THIS session is an enterprise session: it carries a project
   * binding, or its recorded product space is an enterprise space. The kind
   * comes from the account's verified product-space list — never from the
   * record alone. Session layer (POO-205 C7b) keeps such sessions' personal
   * scope empty; this predicate is the backends' defense in depth (system
   * prompt working-directory context, SDK settings cascade, spawn cwd).
   */
  protected isEnterpriseSession(): boolean {
    const session = this.config.session;
    if (!session) return false;
    if (session.projectId) return true;
    if (!session.productSpaceId || !session.accountId) return false;
    return enterpriseSessionKindReader(session.accountId, session.productSpaceId) === 'enterprise';
  }

  /**
   * Check if currently processing a query.
   */
  abstract isProcessing(): boolean;

  /**
   * Respond to a pending permission request.
   *
   * POO-425 (rule 14): implementations MUST forward the 4th `options`
   * argument (the host-validated `persistent` flag rides there) into the
   * shared `applyPermissionDecision` so both backends land answers
   * identically.
   */
  abstract respondToPermission(
    requestId: string,
    allowed: boolean,
    alwaysAllow?: boolean,
    options?: import('../protocol/dto.ts').PermissionResponseOptions,
  ): void;

  /**
   * Run a simple text completion using the agent's auth infrastructure.
   * No tools, no system prompt - just text in → text out.
   * Each backend implements using its own SDK (Claude SDK query() or Codex app-server).
   *
   * @param prompt - The prompt to send
   * @returns The model's response text, or null if completion fails
   */
  /**
   * P1-3（裁决④）：可选 onUsage——后端尽力回报单次补全的用量（取不到时
   * 回 null，绝不算成功计费）；runHeadlessCompletion 借它把花费落到 D13
   * 内部记录与 batch cost 信封（政策 4 花费落盘）。
   */
  abstract runMiniCompletion(
    prompt: string,
    opts?: {
      thinkingLevel?: ThinkingLevel
      onUsage?: (usage: { model?: string; usage?: Record<string, number>; cost?: number | null; pricingEstimated?: boolean } | null) => void
    },
  ): Promise<string | null>;

  /**
   * Execute an LLM query using the agent's auth infrastructure.
   * Used by call_llm tool (via queryFn callback) and potentially by runMiniCompletion.
   *
   * Each backend implements this using its own SDK/session mechanism:
   * - ClaudeAgent: SDK query() with OAuth
   * - PiAgent: One-shot completion via Pi SDK in the subprocess
   *
   * @param request - The query request (prompt, model, systemPrompt, etc.)
   * @param options - POO-134: optional local transport options (abort signal,
   * verification isolation). Never serialized onto the wire request.
   * @returns The model's response text and optional token usage
   */
  abstract queryLlm(request: LLMQueryRequest, options?: LLMQueryOptions): Promise<LLMQueryResult>;

  /**
   * Pre-execute a call_llm request: resolve attachments, validate model, run query.
   * Shared across all backends. Codex overrides validateCallLlmModel() for provider filtering.
   *
   * POO-533（审查高 9）：`options.resolveTierModel` 由 PiAgent 在「至少一档
   * 已配置」时注入——档位解析把具体型号填进 request.model；返回的
   * `queryOptions` 携带 strictModel（worker 不回退）与思考档位（BD-07）。
   * 未注入（两档都没配 / 旗标未武装）时行为与升级前逐字节一致。
   */
  protected async preExecuteCallLlm(input: Record<string, unknown>, options?: {
    resolveTierModel?: (request: LLMQueryRequest) => { request: LLMQueryRequest; queryOptions?: LLMQueryOptions };
  }): Promise<LLMQueryResult> {
    // POO-205 C5: call_llm payload spill goes to the session's ACTUAL store
    // directory (project store for project sessions).
    const sessionPath = this.resolveSessionDir()
      ?? this.sessionStorage.getSessionPath(this.config.workspace.rootPath, this._sessionId);
    let request = await buildCallLlmRequest(input, {
      backendName: this.backendName,
      sessionPath,
      validateModel: this.validateCallLlmModel?.bind(this),
    });
    let queryOptions: LLMQueryOptions | undefined;
    if (options?.resolveTierModel) {
      const resolved = options.resolveTierModel(request);
      request = resolved.request;
      queryOptions = resolved.queryOptions;
    }
    return this.queryLlm(request, queryOptions);
  }

  /**
   * Optional model validation hook for call_llm.
   * Override in subclasses to filter models (e.g., Codex rejects non-OpenAI models).
   * Return undefined to fall back to miniModel.
   */
  protected validateCallLlmModel?(modelId: string): string | undefined;

  /**
   * Pre-execute a spawn_session request: handle help mode or delegate to onSpawnSession.
   * Shared across all backends.
   */
  protected async preExecuteSpawnSession(
    input: Record<string, unknown>
  ): Promise<SpawnSessionResult | SpawnSessionHelpResult> {
    // Help mode — return available config info
    if (input.help) {
      return this.getSpawnSessionHelp();
    }

    // Spawn mode — validate and delegate
    const prompt = input.prompt as string | undefined;
    if (!prompt?.trim()) {
      throw new Error('prompt is required when not in help mode. Call with help=true to see available options.');
    }

    if (!this.onSpawnSession) {
      throw new Error('spawn_session is not available in this context.');
    }

    const request: SpawnSessionRequest = {
      prompt,
      name: input.name as string | undefined,
      llmConnection: input.llmConnection as string | undefined,
      model: input.model as string | undefined,
      enabledSourceSlugs: input.enabledSourceSlugs as string[] | undefined,
      permissionMode: input.permissionMode as SpawnSessionRequest['permissionMode'],
      thinkingLevel: input.thinkingLevel as SpawnSessionRequest['thinkingLevel'],
      labels: input.labels as string[] | undefined,
      workingDirectory: typeof input.workingDirectory === 'string' && input.workingDirectory
        ? expandPath(input.workingDirectory)
        : undefined,
      attachments: input.attachments as SpawnSessionRequest['attachments'],
    };

    return this.onSpawnSession(request);
  }

  /**
   * Get available connections, models, and sources for spawn_session help mode.
   */
  protected getSpawnSessionHelp(): SpawnSessionHelpResult {
    const connections = getLlmConnections();
    const defaultConnectionSlug = getDefaultLlmConnection();
    // POO-205 C7b (P1-5): an enterprise session's spawn_session help lists
    // NO personal data sources.
    const allSources = this.isEnterpriseSession()
      ? []
      : loadAllSources(this.config.workspace.rootPath);
    const activeSlugs = this.sourceManager.getActiveSlugs();

    return {
      connections: connections.map(c => ({
        slug: c.slug,
        name: c.name,
        isDefault: c.slug === defaultConnectionSlug,
        providerType: c.providerType,
        models: (c.models || []).map(m => typeof m === 'string' ? m : m.id),
        defaultModel: c.defaultModel,
      })),
      sources: allSources.map(s => ({
        slug: s.config.slug,
        name: s.config.name,
        type: s.config.type,
        enabled: activeSlugs.has(s.config.slug),
      })),
      defaults: {
        defaultConnection: defaultConnectionSlug,
        permissionMode: this.permissionManager.getPermissionMode(),
      },
    };
  }

  // ============================================================
  // Title Generation (shared implementation using runMiniCompletion)
  // ============================================================

  /**
   * Generate a session title from a user message.
   * Uses runMiniCompletion with the same auth as the main agent.
   *
   * @param message - The user's message to generate a title from
   * @param options.language - Preferred language for the title
   * @returns Generated title (2-5 words), or null if generation fails
   */
  async generateTitle(message: string, options?: { language?: string }): Promise<string | null> {
    try {
      const prompt = buildTitlePrompt(message, options);
      const result = await this.runMiniCompletion(prompt);
      return validateTitle(result);
    } catch (error) {
      this.debug(`[generateTitle] Failed: ${error}`);
      return null;
    }
  }

  /**
   * Regenerate a session title based on recent conversation context.
   * Uses a spread of messages (first, middle, last) to capture the session's purpose.
   *
   * @param recentUserMessages - Spread of user messages
   * @param lastAssistantResponse - The most recent assistant response
   * @param options.language - Preferred language for the title
   * @returns Generated title (2-5 words), or null if generation fails
   */
  async regenerateTitle(recentUserMessages: string[], lastAssistantResponse: string, options?: { language?: string }): Promise<string | null> {
    try {
      const prompt = buildRegenerateTitlePrompt(recentUserMessages, lastAssistantResponse, options);
      const result = await this.runMiniCompletion(prompt);
      return validateTitle(result);
    } catch (error) {
      this.debug(`[regenerateTitle] Failed: ${error}`);
      return null;
    }
  }

  /**
   * Get a bound summarize callback for passing to API tool builders.
   * This allows MCP servers to summarize using the agent's auth infrastructure.
   */
  getSummarizeCallback(): (prompt: string) => Promise<string | null> {
    return this.runMiniCompletion.bind(this);
  }
}

// Re-export for convenience
export { AbortReason };
