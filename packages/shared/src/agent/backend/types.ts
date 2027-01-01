/**
 * Backend Abstraction Types
 *
 * Defines the core interface that all AI backends (Claude, OpenAI, etc.) must implement.
 * The PoloAi facade delegates to these backends, enabling provider switching while
 * maintaining a consistent API surface.
 *
 * Key design decisions:
 * - Provider-agnostic events: All backends emit the same AgentEvent types
 * - Capabilities-driven UI: Model/thinking selectors read from capabilities()
 * - Callback pattern: Facade sets callbacks after creating backend
 * - AsyncGenerator for streaming: Consistent with existing PoloAi API
 */

import type { AgentEvent } from '@polo-ai/core/types';
import type { FileAttachment } from '../../utils/files.ts';
import type { ThinkingLevel } from '../thinking-levels.ts';
import type { PermissionMode } from '../mode-manager.ts';
import type { LoadedSource } from '../../sources/types.ts';
import type { LoadedSkill } from '../../skills/types.ts';
import type { AuthRequest } from '../session-scoped-tools.ts';
// Type-only import — erased at runtime, never a runtime cycle. The
// registry's narrowed lease is the single shared contract (R53): no
// anonymous {record, guard} redeclaration that could drift from it.
import type { SessionScopedToolCallbackLease } from '../session-scoped-tool-callback-registry.ts';
import type { McpClientPool } from '../../mcp/mcp-pool.ts';
import type { Workspace } from '../../config/storage.ts';
import type { SessionConfig as Session } from '../../sessions/storage.ts';
import type { SessionStorage } from '../../sessions/session-storage.ts';
import type { SourceManager } from '../core/source-manager.ts';

// Import AbortReason and RecoveryMessage from core module (single source of truth)
import { AbortReason, type RecoveryMessage } from '../core/index.ts';
export { AbortReason, type RecoveryMessage };

import type { ModelProvider } from '../../config/models.ts';

// Import LLM connection types for auth
import type { LlmAuthType, LlmProviderType } from '../../config/llm-connections.ts';
export type { LlmAuthType, LlmProviderType } from '../../config/llm-connections.ts';

export interface BackendRuntimeUpdate {
  model: string;
  providerType?: LlmProviderType;
  authType?: LlmAuthType;
  runtime?: {
    baseUrl?: string;
    piAuthProvider?: string;
    customEndpoint?: { api: string; supportsImages?: boolean };
    customModels?: Array<string | { id: string; contextWindow?: number; supportsImages?: boolean; thinkingFamily?: import('../thinking-levels.ts').ThinkingFamily }>;
    [key: string]: unknown;
  };
}
import type { AutomationSystem } from '../../automations/index.ts';

/**
 * Provider identifier for AI backends.
 * @deprecated Use ModelProvider from config/models.ts instead
 */
export type AgentProvider = ModelProvider;


// ============================================================
// Callback Types
// ============================================================

/**
 * Permission prompt types for different tool categories.
 * POO-425: `computer_search` / `catastrophic_command` are ask-once cards —
 * they never carry a remember grant.
 */
export type PermissionRequestType = 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval' | 'browser_action' | 'local_folder_access' | 'computer_search' | 'catastrophic_command';

/**
 * Permission request callback signature.
 * Called when a tool requires user permission before execution.
 */
export type PermissionCallback = (request: {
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
   * POO-179 read-only presentation metadata: whether the prompt's "Always
   * Allow" action would remember this request for the session. Missing,
   * unknown or false must never show the action; it is not an authorization
   * credential and never enters PermissionResponseOptions.
   */
  canRememberForSession?: boolean;
  /**
   * POO-365, type 'local_folder_access' only: the personal folders this call
   * touches, as the display keys (`~/Downloads`) the per-session folder
   * memory is written with on "Always Allow".
   */
  folderKeys?: string[];
  /** POO-365, 'local_folder_access' only: display paths for the card. */
  folderPaths?: string[];
  /**
   * POO-425, location cards only: structured subject for the plain-language
   * main sentence (which app / which other project). Absent = legacy request.
   */
  subject?: import('@polo-ai/core/types').PermissionSubject;
  /**
   * POO-425: which remember buttons the card offers (「这次对话都允许」 /
   * 「始终允许」). Backends pass the pipeline's `grant` through verbatim;
   * absent = legacy request.
   */
  grant?: import('@polo-ai/core/types').PermissionGrantOptions;
}) => void;

/**
 * Outcome of a plan submission (POO-565). The host tells the SubmitPlan tool
 * handler whether anyone can review the plan:
 * - `awaiting_review`: the plan was surfaced to a reviewer; the turn stops and
 *   waits for the accept/revise/discard decision.
 * - `unattended`: nobody on this session can review or approve plans — the
 *   handler returns the unattended notice as the tool result and the turn
 *   CONTINUES within the current permission settings.
 */
export type PlanSubmitOutcome = { kind: 'awaiting_review' } | { kind: 'unattended' };

/**
 * Plan submission callback signature.
 * Called when agent submits a plan for user review. May return a
 * {@link PlanSubmitOutcome} (sync or async); `void` = `awaiting_review`.
 */
export type PlanCallback = (planPath: string) => Promise<PlanSubmitOutcome | void> | PlanSubmitOutcome | void;

/**
 * POO-565 U8 (Q22): plan-mode confirmation state machine outcome — canonical
 * definition lives in @polo-ai/session-tools-core (the POO-566 tool and the
 * host callback both speak it); re-exported here for the agent surface.
 */
export type {
  PlanModeRequestPayload,
  PlanModeRequestOutcome,
} from '@polo-ai/session-tools-core';

/**
 * Auth request callback signature.
 * Called when a source requires authentication.
 */
export type AuthCallback = (request: AuthRequest) => void;

/**
 * Question request callback signature.
 * Called when the agent requests structured user input (request_user_input).
 * May return a Promise — the session layer's durable handoff is awaited by
 * the tool handler so failures surface as tool errors.
 */
export type QuestionRequestedCallback = (
  questions: import('@polo-ai/session-tools-core').RequestUserInputQuestionArgs[],
  /** The issuing turn's processing generation, stamped by the agent at tool-call time. */
  generationAtRequest: number
) => void | Promise<void>;

/**
 * Source change callback signature.
 * Called when a source is activated, deactivated, or modified.
 */
export type SourceChangeCallback = (slug: string, source: LoadedSource | null) => void;

/**
 * Source activation request callback.
 * Returns true if source was successfully activated.
 */
export type SourceActivationCallback = (sourceSlug: string) => Promise<boolean>;

// ============================================================
// Lifecycle Types
// ============================================================

/**
 * Result of backend post-initialization (auth injection, config setup).
 * Returned by postInit() so the session layer can surface warnings.
 */
export interface PostInitResult {
  /** Whether auth credentials were successfully injected */
  authInjected: boolean;
  /** Optional warning message to surface in UI */
  authWarning?: string;
  /** Severity level for the warning */
  authWarningLevel?: 'error' | 'warning' | 'info';
}

/**
 * Context for applying bridge/config updates mid-session.
 * Used when sources change, tokens refresh, or auth completes.
 */
export interface BridgeUpdateContext {
  /** Path to the session folder */
  sessionPath: string;
  /** Currently enabled sources */
  enabledSources: LoadedSource[];
  /** Pre-built MCP server configs */
  mcpServers: Record<string, SdkMcpServerConfig>;
  /** Session ID */
  sessionId: string;
  /** Workspace root path */
  workspaceRootPath: string;
  /** Descriptive context for logging (e.g., 'token refresh', 'source enable') */
  context: string;
  /** URL of the McpPoolServer HTTP endpoint */
  poolServerUrl?: string;
}

/**
 * Host runtime context passed from the application shell (Electron/CLI/etc.).
 * This is intentionally provider-agnostic metadata; backend drivers resolve
 * provider-specific paths from this context internally.
 */
export interface BackendHostRuntimeContext {
  /** App root path (packaged app path or repository root in development) */
  appRootPath: string;
  /** Optional resources path (needed for packaged Windows runtime resolution) */
  resourcesPath?: string;
  /** Whether the host app is running as a packaged build */
  isPackaged: boolean;
  /** Optional runtime override for Node/Bun executable */
  nodeRuntimePath?: string;
  /** Optional interceptor bundle override (CJS bundle loaded via --require) */
  interceptorBundlePath?: string;
}

/**
 * Provider-agnostic backend configuration used by the session layer.
 * Provider-specific runtime details are resolved by backend drivers internally.
 */
export interface CoreBackendConfig {
  /** Minted only from verified CLI desktop authority; independent of permission mode. */
  toolExecutionPolicy?: import('../tool-execution-policy').ToolExecutionPolicy;
  /** Trusted standalone bootstrap preserves user global Skills despite private HOME. */
  localGlobalSkillsRoot?: string;
  /** Host-owned local execution lease; independent of managed billing admission. */
  assertExecutionCurrent?: () => void;
  /** Host-owned admission and metering for managed Polo model requests. */
  managedBilling?: import('../../credentials/managed-billing-observation').ManagedBillingHooks;
  /**
   * POO-438: explicit authorization for the Pi subprocess spawn to ADOPT the
   * prewarmed managed-desktop assistant subprocess. Set ONLY by the
   * interactive managed-desktop session construction (constructAgentUnlocked).
   * Never set for: the temporary title agents, the remote-transfer summary /
   * automation agents, app-SDK sessions, Bedrock, CLI one-shot — none of
   * those may claim the pool's child, and the flag is an explicit marker
   * precisely so this is never INFERRED from shapes like managedBilling
   * (POO-438 review HIGH). POO-438 final arbitration: the PRODUCTION managed
   * connection is itself a custom-endpoint wire shape (the admin gateway,
   * openai-completions) and DOES adopt — the gate excludes only a USER
   * custom endpoint (no managed billing). PiAgent additionally re-checks the
   * spawn shape (CLI scope, user custom endpoint, Bedrock) before claiming.
   */
  mayAdoptWarmPiSubprocess?: boolean;
  /** Main-owned canonical Skill discovery and per-use permission; absent means unavailable. */
  canonicalSkills?: {
    /** Fresh Main-owned ProductSpace policy. Enterprise never inherits personal/global Skills. */
    allowLocalSkills?: () => Promise<boolean>;
    load: (turnId?: string) => Promise<import('../../skills/types.ts').LoadedSkill[]>;
    authorize: (paths: readonly string[], turnId: string) => Promise<void>;
    finish: (turnId: string) => Promise<void>;
  };

  /**
   * R51/R53: notified whenever the backend re-registers or merges its
   * session-scoped callback record (e.g. PiAgent's per-turn merge) — the
   * SessionManager re-binds the OWNER lease (`ManagedSession.callbackLease`)
   * to the returned lease so disposal cleanup always CASses against the
   * backend's CURRENT record/guard pair. The lease is the SHARED named
   * contract (`SessionScopedToolCallbackLease`) with a REQUIRED owner token —
   * no anonymous redeclaration that could drift from the registry.
   */
  onSessionCallbackLeaseChanged?: (lease: SessionScopedToolCallbackLease) => void;

  /**
   * R52-B/R53: the immutable RUNTIME OWNER TOKEN for this backend's
   * construction. Carried by the backend's register/merge calls into the
   * session-scoped callback registry — a mismatch with the live lease's
   * owner REJECTS the outright (a stale runtime can never merge into a
   * successor's record). Backends FAIL CLOSED when this is absent: the
   * registry's owner-bearing APIs have no token-less path.
   */
  sessionCallbackOwnerToken?: string;

  /**
   * POO-196: per-call re-authorized project context facade factory, injected
   * by the session layer (server-core owns HandlerDeps; shared backends only
   * ever see this factory — the dependency direction stays shared ← server).
   * Null/absent = the backend never obtains a facade and the
   * project_context_* handlers fail closed. The factory itself re-checks the
   * trusted scope on every construction — nothing is cached here.
   */
  getProjectContext?: () => import('@polo-ai/session-tools-core').ProjectContextFacade | null;

  /**
   * POO-450 (U6): per-call re-authorized file-edit facade factory, injected
   * by the session layer (same discipline as getProjectContext — server-core
   * owns the judgments; shared backends only see this factory). Null/absent =
   * the edit_file_at / open_file_in_sidebar handlers fail closed.
   */
  getFileEditAt?: () => import('@polo-ai/session-tools-core').FileEditAtFacade | null;

  /**
   * POO-260 U-C6: per-call re-authorized personal-memory channel facade
   * factory, injected by the session layer (same discipline as
   * getProjectContext). Null/absent = the memory channel is NOT effective
   * (未登录窗口/运营未配/用户开关关) — update_user_preferences keeps its
   * legacy behavior and memory_search answers unavailable.
   */
  getPersonalMemoryChannel?: () => import('@polo-ai/session-tools-core').PersonalMemoryChannelFacade | null;

  /**
   * POO-486 U2: per-call re-authorized connector facade factory, injected by
   * the session layer (same discipline as getProjectContext). Null/absent =
   * the connector_* handlers fail closed (未连接) — never a fabricated answer.
   */
  getConnectorTools?: () => import('@polo-ai/session-tools-core').ConnectorToolsFacade | null;

  /**
   * POO-667 C0 (wired by POO-673 C1 / C7-D1): per-call re-authorized
   * capability facade factory, injected by the session layer (same discipline
   * as getConnectorTools — server-core owns the registry bridge; shared
   * backends only see this factory). Null/absent = all 13 capability tool
   * handlers fail closed with plain words (本回合没有开启 Polo 能力工具).
   * Read AT TOOL-CALL TIME so a mid-turn demotion (pair revoked, space
   * switched, plan mode armed) stops resolving immediately.
   */
  getCapabilityTools?: () => import('@polo-ai/session-tools-core').CapabilityToolsFacade | null;

  /** Workspace configuration */
  workspace: Workspace;

  /** Runtime-owned session storage used for every Polo-managed artifact path. */
  sessionStorage?: SessionStorage;

  /** Session configuration (for resume) */
  session?: Session;

  /**
   * POO-205 C5: the session's ACTUAL store directory — the SessionManager
   * derives it from the record's projectId (a project session lives in
   * `{workspaceRoot}/project-sessions/{projectId}/sessions/{id}`, never in
   * the legacy workspace root) and sends it here. Every session-scoped
   * artifact path (transcripts, plans, data, downloads, screenshots, MCP
   * payload spill) MUST resolve through this directory. When absent (older
   * hosts, external callers), backends fall back to the legacy
   * `{workspace.rootPath}/sessions/{id}` layout so nothing breaks — which is
   * exactly right for personal-space sessions, whose store IS that layout.
   */
  sessionDir?: string;

  /** Initial model ID */
  model?: string;

  /** Mini/utility model for summarization/title generation/mini-completions */
  miniModel?: string;

  /** Initial thinking level */
  thinkingLevel?: ThinkingLevel;

  /** Headless mode flag (disables interactive tools) */
  isHeadless?: boolean;

  /** Skip agent-level config file watching (server already owns a workspace-level watcher) */
  skipConfigWatcher?: boolean;

  /** Debug mode configuration */
  debugMode?: {
    enabled: boolean;
    logFilePath?: string;
  };

  /** System prompt preset ('default' | 'mini' | custom string) */
  systemPromptPreset?: 'default' | 'mini' | string;

  /** Workspace-level automation system for user-defined automations (automations.json) */
  automationSystem?: AutomationSystem;

  /**
   * Per-session environment variable overrides for the SDK subprocess.
   * Spread after process.env in backend-specific option builders.
   */
  envOverrides?: Record<string, string>;

  /**
   * Centralized MCP client pool for source tool execution.
   * Owns all MCP source connections in the main process.
   */
  mcpPool?: McpClientPool;

  /**
   * URL of the McpPoolServer HTTP endpoint for this session.
   * External SDK subprocesses connect here to access pool-managed MCP tools.
   */
  poolServerUrl?: string;

  /** Callback when SDK session ID is captured/updated */
  onSdkSessionIdUpdate?: (sdkSessionId: string) => void;

  /** Callback when SDK session ID is cleared (e.g., after failed resume) */
  onSdkSessionIdCleared?: () => void;

  /**
   * Called when the agent decides the persisted branch-fork metadata
   * (branchFromSdkSessionId / branchFromSdkCwd / branchFromSdkTurnId) is
   * unrecoverable on this machine — typically because the parent's sdk cwd
   * doesn't exist locally (cross-machine session import) or the SDK fork
   * spawn failed before establishing a child session.
   *
   * Implementations MUST clear all four fields (including sdkSessionId)
   * atomically and persist. `onSdkSessionIdCleared` is insufficient because
   * it only clears sdkSessionId — branch fields would reload from disk
   * on next launch and re-trigger the failure.
   */
  onBranchForkInvalidated?: () => void;

  /** Callback to get recent messages for recovery context */
  getRecoveryMessages?: () => RecoveryMessage[];

  /**
   * Get ALL parent messages for branch fork fallback (not limited to 6).
   * Called when SDK-level branch fork fails and we need to summarize
   * the parent conversation for context injection via mini completion.
   * Returns empty array for non-branched sessions.
   */
  getBranchFallbackMessages?: () => RecoveryMessage[];

  /**
   * Callback to get branch seed messages (up to branch cutoff) for first turn in seeded branch mode.
   * When provided and non-empty, BaseAgent injects a hidden context block before the first user turn.
   */
  getBranchSeedMessages?: () => RecoveryMessage[];

  /** Callback invoked after branch seed context has been injected. */
  markBranchSeedApplied?: () => void;

  /** One-shot hidden summary to inject on the first turn of a transferred session. */
  getTransferredSessionSummary?: () => string | null;

  /** Callback invoked after transferred session summary has been injected. */
  markTransferredSessionSummaryApplied?: () => void;

  /**
   * Optional callback to resize an oversized image for API compatibility.
   * Called from PreToolUse when Read targets an image exceeding the base64 size limit.
   * Returns path to the resized temp file, or null if resize not possible.
   * Provided by the host app (Electron uses nativeImage, server could use sharp, etc.).
   */
  onImageResize?: (filePath: string, maxSizeBytes: number) => Promise<string | null>;

  /** Enable 1M context window for Opus 4.7. Default: true. Set false to use 200K and conserve usage limits. */
  enable1MContext?: boolean;

  /**
   * Pre-computed source configurations for initial setup.
   * Passed at construction so backends can set up sources in postInit().
   */
  initialSources?: {
    enabledSources: LoadedSource[];
    mcpServers: Record<string, SdkMcpServerConfig>;
    apiServers: Record<string, unknown>;
    enabledSlugs: string[];
  };
}

// ============================================================
// Backend Interface
// ============================================================

/**
 * Options for the chat method.
 */
export interface ChatOptions {
  /** Retry flag (internal use for session recovery) */
  isRetry?: boolean;
  /** Override thinking level for this message only */
  thinkingOverride?: ThinkingLevel;
  /** POO-293: slugs whose SKILL.md body was already inlined into this turn's
   *  message by the server; the agent skips the read-first directive and
   *  prerequisites for exactly those skills. */
  satisfiedSkillSlugs?: string[];
  /** POO-293: slugs the user named that the server already classified as
   *  disabled / not found and explained to the model inside this turn's
   *  message. The agent must not fail the turn for them. */
  unavailableSkillSlugs?: string[];
  /** POO-293: the server-inlined skill bodies (and the unavailable-mention
   *  reminder) for this turn's named skills. Appended to the model input as
   *  its own part AFTER mention parsing — it is never scanned for mentions
   *  and never treated as the turn's user message. */
  invokedSkillsContext?: string;
  /** POO-349 U2b (review item 2): the turn texts that on-demand tool mention
   *  preloading may scan — the user's message (skill paths stripped) plus the
   *  explicitly triggered skill read directive and the server-inlined skill
   *  bodies. BaseAgent.chat assembles a SEPARATE effectiveMessage for the
   *  model that also carries system-injected blocks (<native_skill_discovery>
   *  advertises bundled Skills whose descriptions name session tools like
   *  render_ui / generate_app; branch seed / transfer / recovery blocks replay
   *  past transcript) — those must never preload tools on their own, so they
   *  stay out of this list. When absent, backends fall back to defensively
   *  stripping the assembled message (extractPreloadScannableText). Claude
   *  ignores it. */
  mentionScanTexts?: readonly string[];
  /**
   * POO-350 U3: THIS turn's available skills (effective bundled + canonical),
   * snapshot by BaseAgent.chat. When the context-on-demand flow is active the
   * Pi backend turns this into the stable `<skill_catalog>` system-prompt
   * block and the per-turn `load_tools({ skills })` lookup snapshot. Other
   * backends (Claude) ignore it — zero impact.
   */
  onDemandSkills?: readonly LoadedSkill[];
  /** POO-350 U3: whether personal local Skills are allowed this turn — rides
   * alongside {@link ChatOptions.onDemandSkills} so the catalog carries the
   * same local-Skills/bundled policy statement the discovery block had. */
  onDemandLocalSkillsAllowed?: boolean;
  /**
   * POO-481 (plan §4): this turn's plan (task list) hand-off, Pi backend
   * only. `record` is the SessionManager's persisted copy (facts-stripped);
   * `continuation` = the worker's plan continuation loop may run this turn.
   * Absent = no plan turn: sessions without the field behave exactly like
   * v0.91.0 (plan §11). Other backends ignore it.
   */
  planTurn?: { record: import('@polo-ai/core/types').PlanRecordSnapshot | null; continuation: boolean };
  /**
   * POO-559 卡 D: this turn's reusable sub-agent catalog (brain library,
   * pre-formatted `<sub_agents>…</sub_agents>` block from
   * delegate/library/catalog.ts). Appended by BaseAgent.chat as the LAST
   * message part — after mention parsing, never scanned for mentions and
   * never treated as the turn's user message (same discipline as
   * {@link ChatOptions.invokedSkillsContext}). Empty / absent adds zero
   * bytes: turns without library entries are byte-identical to before.
   * Wiring (who fills it per turn) lands with the SessionManager card.
   */
  subAgentCatalog?: string;
  /**
   * POO-569 B2: the approved-plan context pin (D6). The worker validates the
   * path (realpath inside the session's plans/ folder), reads the file and
   * reinjects its full text after a compaction (the `<approved-plan>` section
   * of the context-restored message). Absent = no plan section; the path
   * itself never touches the user-visible message bytes. Pi backend only —
   * other backends ignore it.
   */
  contextPin?: { planPath?: string };
  /**
   * POO-570 C1 review P1-7; round-3 R2: the user's ORIGINAL text for this
   * turn (before hidden frames were appended — the main process' suffix
   * frames AND base-agent's own assembly frames). BaseAgent.chat computes it
   * at the common framing point (upstream rawUserText wins when the main
   * process framed; otherwise the pre-frame message rides), so every
   * backend's frames are covered. The worker records it as the
   * key-requirements source; the persisted user message carries the framed
   * form. Absent when no frames rode anywhere (byte-identical request
   * shape). Pi backend only — other backends ignore it.
   */
  rawUserText?: string;
}

/**
 * SDK-compatible MCP server configuration.
 * Supports HTTP/SSE (remote) and stdio (local subprocess) transports.
 */
export type SdkMcpServerConfig =
  | {
      type: 'http' | 'sse';
      url: string;
      headers?: Record<string, string>;
      /** Environment variable name containing bearer token (Codex-specific) */
      bearerTokenEnvVar?: string;
    }
  | {
      type: 'stdio';
      command: string;
      args?: string[];
      /** Environment variables to set (literal values) */
      env?: Record<string, string>;
      /** Environment variable names to forward from parent process (Codex-specific) */
      envVars?: string[];
      /** Working directory for the server process (Codex-specific) */
      cwd?: string;
    };

/**
 * Core backend interface - all AI providers must implement this.
 *
 * The interface is designed to:
 * 1. Abstract provider differences (Claude SDK vs OpenAI Responses API)
 * 2. Enable the facade pattern in PoloAi
 * 3. Support streaming via AsyncGenerator
 * 4. Allow capability-based UI adaptation
 */
export interface AgentBackend {
  // ============================================================
  // Chat & Lifecycle
  // ============================================================

  /**
   * Send a message and stream back events.
   * This is the core agentic loop - handles tool execution, permission checks, etc.
   *
   * @param message - User message text
   * @param attachments - Optional file attachments
   * @param options - Optional chat configuration
   * @yields AgentEvent stream
   */
  chat(
    message: string,
    attachments?: FileAttachment[],
    options?: ChatOptions
  ): AsyncGenerator<AgentEvent>;

  /**
   * Abort current query (user stop or internal abort).
   *
   * @param reason - Optional reason for abort (for logging/debugging)
   */
  abort(reason?: string): Promise<void>;

  /**
   * Force abort with specific reason.
   * Used for true hard-stop semantics (user stop, redirect fallback, teardown).
   *
   * @param reason - AbortReason enum value
   */
  forceAbort(reason: AbortReason): void;

  /**
   * POO-502 r4 (P2): the session layer is starting a stop teardown of the
   * live turn — latch undelivered-steer reporting NOW, before the teardown's
   * await windows (e.g. a durable goal-pause flush) open. A steer report
   * arriving inside those windows must clear silently: reporting would
   * re-queue the message behind the teardown and auto-start a turn the user
   * asked to stop ("stopping means do not start new turns"). Optional —
   * backends whose undelivered-steer reporting has no async window (the
   * legacy in-process single slot is cleared synchronously by forceAbort)
   * need not implement it.
   */
  beginStopTeardown?(): void;

  /**
   * Interrupt the current turn because control is being handed to the UI.
   *
   * Used for pause points like plan submission and auth requests, where the
   * session should stop cleanly without necessarily using the backend's
   * hardest abort primitive.
   *
   * @param reason - AbortReason enum value for the handoff boundary
   */
  interruptForHandoff(reason: AbortReason): void;

  /**
   * Redirect the agent mid-stream with a new user message.
   * Called when the user sends a message while the agent is still processing.
   *
   * Each backend decides its own strategy:
   * - Backends with native steering (e.g., Pi) inject the message into the
   *   current stream and return true — events continue through the existing
   *   generator, no abort needed.
   * - Backends without steering call forceAbort(Redirect) internally and
   *   return false — the session layer queues the message for re-send.
   *
   * @param message - The new user message
   * @returns true if steered (events flow through existing stream),
   *          false if aborted (session layer must queue + re-send)
   */
  redirect(message: string): boolean;

  /**
   * POO-205 C7a (R12): replace the session's project-context system-prompt
   * block mid-session. The session layer re-proves membership on every send
   * (project-context-resolver) and pushes the admin-proven snapshot here so
   * instruction edits take effect on the CURRENT turn — before the user
   * message is appended. `undefined` clears the override, falling back to the
   * session-config snapshot. Backends without per-turn system-prompt
   * assembly may ignore it (the next turn rebuilds from config anyway).
   * POO-526: the optional second argument rides the session's stable project
   * id on the same live override — kept out of the snapshot object, which is
   * replaced wholesale and would drop it.
   */
  updateProjectContext(context: { name: string; purpose?: string; instructions?: string } | undefined, projectId?: string): void;

  /**
   * Run a simple text completion using the backend's auth infrastructure.
   * Used for connection testing, title generation, and summarization.
   * The optional options escalate the call onto the invocation-default model
   * with a real thinking level (POO-516 修复轮 P1-4 — the front desk's
   * escalated judge tier); without them the legacy mini shape applies.
   */
  /** P1-3（裁决④）：可选 onUsage——后端尽力回报单次补全用量（取不到回 null）。 */
  runMiniCompletion(
    prompt: string,
    opts?: {
      thinkingLevel?: string
      onUsage?: (usage: { model?: string; usage?: Record<string, number>; cost?: number | null; pricingEstimated?: boolean } | null) => void
    },
  ): Promise<string | null>;

  /**
   * Clean up resources (MCP connections, watchers, etc.)
   */
  destroy(): void;

  /**
   * Alias for destroy() for consistency.
   */
  dispose(): void;

  /**
   * Post-construction initialization.
   * Handles auth injection, initial config generation, etc.
   * Called after construction and callback wiring, before first chat().
   * R51: `options.signal` is aborted by the SessionManager when the bounded
   * construction wait expires — implementations must stop and apply zero
   * further side effects once the signal fires.
   */
  postInit(options?: { signal?: AbortSignal }): Promise<PostInitResult>;

  /**
   * Apply bridge/config updates mid-session.
   * Called when sources change, tokens refresh, or auth completes.
   * Each backend implements its own strategy:
   * - Codex: regenerates config.toml and queues reconnect
   * - Copilot: writes bridge-config.json and credential cache
   * - Claude/Pi: no-op (they don't use bridge-mcp-server)
   */
  applyBridgeUpdates(context: BridgeUpdateContext): Promise<void>;

  /**
   * Ensure branch sessions are backend-ready before first user message.
   * Called at branch creation time to avoid creating "fake branches" that have
   * copied transcript history but no actual backend branch context.
   *
   * Default behavior can be a no-op for providers that don't need preflight.
   */
  ensureBranchReady(): Promise<void>;

  /**
   * Check if currently processing a query.
   */
  isProcessing(): boolean;

  /**
   * POO-247: whether the backend's long-lived runtime (e.g. a persistent
   * subprocess) is still usable. Optional: backends that spawn per query
   * (and plain test doubles) are healthy by default and omit it. The session
   * layer consults this before reusing a cached agent on a new prompt — a
   * dead runtime is disposed and rebuilt instead of failing the turn locally
   * before billing ever sees the request.
   */
  isRuntimeHealthy?(): boolean;

  // ============================================================
  // Model & Thinking Configuration
  // ============================================================

  /** Get current model ID */
  getModel(): string;

  /** Set model (should validate against capabilities) */
  setModel(model: string): void;

  /**
   * Update runtime-affecting provider config without recreating the backend.
   * Backends return false when the update cannot be applied in-place and the
   * session manager should fall back to an idle restart.
   */
  updateRuntimeConfig?(update: BackendRuntimeUpdate): Promise<boolean>;

  /**
   * Dispose resources before an idle backend restart. Backends with subprocesses
   * can wait for child process exit here to avoid transient process leaks.
   */
  disposeForRestart?(): Promise<void>;

  /** Get current thinking level */
  getThinkingLevel(): ThinkingLevel;

  /** Set thinking level */
  setThinkingLevel(level: ThinkingLevel): void;

  // ============================================================
  // Permission Mode
  // ============================================================

  /** Get current permission mode */
  getPermissionMode(): PermissionMode;

  /** Set permission mode */
  setPermissionMode(mode: PermissionMode): void;

  /**
   * Stamp the processing generation of the turn this agent is currently
   * processing — called by the SessionManager at every turn start (and after
   * agent creation) so request_user_input callbacks carry their issuing
   * turn's generation.
   */
  setSessionTurnGeneration(generation: number): void;

  // ============================================================
  // State
  // ============================================================

  /** Get SDK session ID (for resume, null if no session) */
  getSessionId(): string | null;

  /** Whether this backend supports session branching */
  readonly supportsBranching: boolean;

  // ============================================================
  // Source Management
  // ============================================================

  /**
   * Set the MCP server configurations for sources.
   * Called by facade when sources are activated/deactivated.
   *
   * @param mcpServers Pre-built MCP server configs with auth headers
   * @param apiServers In-process MCP servers for REST APIs
   * @param intendedSlugs Source slugs that should be considered active
   */
  setSourceServers(
    mcpServers: Record<string, SdkMcpServerConfig>,
    apiServers: Record<string, unknown>,
    intendedSlugs?: string[]
  ): void | Promise<void>;

  /**
   * Get currently active source slugs.
   */
  getActiveSourceSlugs(): string[];

  /**
   * Get the raw user message for the current turn (cleared between turns).
   * Used by SessionManager.activateSourceInSessionFn to capture the message
   * that should be re-sent after a source_test-triggered auto-restart.
   */
  getCurrentTurnUserMessage(): string | null;

  /**
   * Schedule a source-activation auto-restart. Consumed by the backend's
   * event loop after the next tool_result, which yields `source_activated`
   * and `forceAbort`s the turn. SessionManager's `source_activated` handler
   * then schedules the server-side resend with a "[{slug} activated]" suffix
   * (polo-ai-oss#804). Set by SessionManager after a successful mid-turn
   * activation (source_test auto-enable).
   */
  setPendingSourceActivationRestart(pending: { sourceSlug: string; userMessage: string }): void;

  /**
   * Get all sources (for context injection).
   */
  getAllSources(): LoadedSource[];

  /**
   * Set all sources (for context injection).
   */
  setAllSources(sources: LoadedSource[]): void;

  /**
   * Mark a source as unseen (will show introduction text again).
   */
  markSourceUnseen(sourceSlug: string): void;

  /**
   * Get a bound summarize callback for passing to API tool builders.
   */
  getSummarizeCallback(): (prompt: string) => Promise<string | null>;

  // ============================================================
  // Session & Workspace State
  // ============================================================

  /** Update the working directory */
  updateWorkingDirectory(path: string): void;

  /** Update the SDK cwd (transcript storage location) */
  updateSdkCwd(path: string): void;

  /** Set workspace configuration */
  setWorkspace(workspace: Workspace): void;

  /** Set session ID */
  setSessionId(sessionId: string | null): void;

  /** Get SourceManager for advanced queries */
  getSourceManager(): SourceManager;

  /** Generate a session title from user message */
  generateTitle(message: string, options?: { language?: string }): Promise<string | null>;

  /** Regenerate a session title from recent conversation */
  regenerateTitle(recentUserMessages: string[], lastAssistantResponse: string, options?: { language?: string }): Promise<string | null>;

  // ============================================================
  // Permission Resolution
  // ============================================================

  /**
   * Respond to a pending permission request.
   *
   * @param requestId - Permission request ID
   * @param allowed - Whether permission was granted
   * @param alwaysAllow - Whether to remember this permission for session
   * @param options - Optional response options; POO-425 `persistent: true` is
   * the 「始终允许」 action (project-level remembered grant). Only honored
   * when the card actually offered the project level; otherwise dropped.
   */
  respondToPermission(
    requestId: string,
    allowed: boolean,
    alwaysAllow?: boolean,
    options?: import('../../protocol/dto.ts').PermissionResponseOptions,
  ): void;

  // ============================================================
  // Callbacks (set by facade after construction)
  // ============================================================

  /** Called when a tool requires permission */
  onPermissionRequest: PermissionCallback | null;

  /** Called when agent submits a plan */
  onPlanSubmitted: PlanCallback | null;

  /**
   * POO-565 U8 (Q22): the plan-mode confirmation state machine callback —
   * set by the facade after construction; the POO-566 tool reaches it through
   * the session callback registry forwarding.
   */
  onPlanModeRequested:
    | ((request: import('@polo-ai/session-tools-core').PlanModeRequestPayload) => Promise<import('@polo-ai/session-tools-core').PlanModeRequestOutcome>)
    | null;

  /** Called when a source requires authentication */
  onAuthRequest: AuthCallback | null;

  /** Called when the agent requests structured user input (request_user_input) */
  onQuestionRequested: QuestionRequestedCallback | null;

  /**
   * POO-331 S3: app-decision asking channel (chat-side write tools). Same
   * generation-binding discipline as onQuestionRequested.
   */
  onAppDecisionRequested:
    | ((decision: import('@polo-ai/session-tools-core').AppDecisionRequest, generationAtRequest: number) => void | Promise<void>)
    | null;

  /**
   * POO-134: called when the agent files a structured goal_update report on a
   * Goal turn. Stages the report for the server's GoalController — never
   * applied directly; the matching successful goal_update tool_result of the
   * SAME turn is what authorizes application.
   */
  onGoalUpdateReport: ((report: import('@polo-ai/session-tools-core').GoalUpdateReport, generationAtRequest: number) => void | Promise<void>) | null;

  /**
   * Per-turn capability flag: whether the request_user_input tool is visible.
   * Set by the session layer before each turn (desktop interactive sessions
   * only); backends read it when building/registering their toolset.
   */
  allowRequestUserInput: boolean;

  /**
   * Per-turn capability flag: whether the render_ui tool (Generative UI
   * inline cards) is visible. Set by the session layer before each turn —
   * desktop interactive sessions with the generativeUI.inline toggle on;
   * every other combination fails closed.
   */
  allowRenderUi: boolean;

  /**
   * Per-turn capability flag: whether the generate_app tool (Generative UI
   * canvas apps) is visible. Set by the session layer before each turn —
   * desktop interactive sessions with the generativeUI.canvas toggle on;
   * every other combination fails closed.
   */
  allowGenerateApp: boolean;

  /**
   * POO-134: per-turn capability flag: whether the goal_update report tool is
   * visible. Set by the session layer before each turn — ONLY turns the
   * GoalController bound to the session's running Goal; every other turn
   * fails closed without it.
   */
  allowGoalUpdate: boolean;

  /**
   * POO-196: per-turn capability flag: whether the project_context_search /
   * project_context_read tools are visible. Set by the session layer before
   * each turn — ONLY turns whose session is bound to the CURRENTLY committed
   * enterprise project with valid membership. Every other turn (personal
   * space, unbound, non-desktop, hidden/mini) fails closed without it.
   */
  allowProjectContext: boolean;

  /**
   * POO-503: whether the automations_* tools (automations_create /
   * automations_update / automations_set_enabled) are visible on this
   * backend. OPTIONAL — unlike the per-turn flags above there is no
   * session-layer stamping: the canonical fact is the delegation facade the
   * host registered for the session, and both backends read it at
   * registration/prompt time via sessionAllowsProjectAutomations(sessionId)
   * (see pi-agent.ts / claude-agent.ts). Default semantics when absent:
   * true (today's visible surface — the handlers fail closed without a
   * facade).
   */
  allowProjectAutomations?: boolean;

  /**
   * POO-533: per-turn capability flag — whether the delegate tool (one-shot
   * sub-brain) is visible. Set by the session layer before each turn ONLY
   * when at least one delegate tier is configured (deployed delegatePolicy)
   * and the session is neither hidden nor mini; every other turn fails
   * closed. The Pi backend reads it when registering its toolset and in the
   * executeSessionTool branch; the Claude backend wires it with card 5.
   */
  allowDelegate?: boolean;

  /**
   * POO-552 (U6/D2): per-turn capability flag — whether send_chat_file is
   * visible. Set by the session layer before each turn ONLY when the
   * workspace runs a message channel AND the session has a CONNECTED
   * media-capable binding; every other turn fails closed. Both backends
   * forward it into their toolset builder (drift-detected on Pi).
   */
  allowChatFileSend?: boolean;

  /**
   * POO-566 D4: per-turn capability flag — whether request_plan_mode is
   * visible. Set by the session layer before each turn ONLY for desktop
   * attended turns (not hidden, not mini) on a backend that can host the
   * plan overlay (planModeSupportedForSession) — the Claude backend and
   * every unattended entry keep the tool invisible. Both backends forward
   * it into their toolset builder (drift-detected on Pi).
   */
  allowPlanModeRequest?: boolean;

  /**
   * POO-667 C0: per-turn capability flag — whether the 13 Polo capability
   * tools (project_list/create/update/archive/restore, member list/search/
   * add/update_role/remove, connector_feishu status/connect/disconnect) are
   * visible. OPTIONAL: C0 ships the pass-through only — the session layer's
   * stamping (computeCapabilityToolsEligibility) arrives with C1, so every
   * backend that does not know the flag keeps its exact previous tool set
   * (the canonical filter defaults false, fail closed). Both backends
   * forward it into their toolset builder (drift-detected on Pi).
   */
  allowPoloCapabilities?: boolean;

  /**
   * POO-533 (B1): the delegate sub-activity seam — brain tool events enter
   * the agent event queue (processEvent persists them). Null = not wired.
   */
  emitDelegateSubactivity?: ((event: import('../delegate/contract').DelegateSubactivityEvent) => void) | null;

  /**
   * POO-533: the delegate execution entry — the session layer stamps the
   * coordinator's dispatch here when the turn arms the tool. Null = delegate
   * not available on this backend.
   */
  runDelegate?: ((input: Record<string, unknown>, ctx: { sessionId: string; turnId: string; parentToolUseId: string; permissionMode?: PermissionMode; planMode?: boolean }) => Promise<import('../delegate/contract').DelegateToolResult>) | null;

  /**
   * POO-533: the brain's tool-execution route — the session layer stamps the
   * coordinator's handleToolRequest here. Null = brains cannot execute tools.
   */
  onDelegateToolRequest?: ((req: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ content: string; isError: boolean }>) | null;

  /**
   * POO-533（审查阻塞 8）：迟到的 delegate_result 补记账钩子——会话层把它
   * stamp 到协调器的 recordLateResult，超时后到达的用量不丢计量。
   * POO-609（C2 审查 R1）：迟到的 toolCalls（按尝试计数）同样带出——取消/
   * 超时先结算的 run 不丢工具留痕。
   */
  onDelegateLateResult?: ((runId: string, result: { usage?: import('../delegate/contract').DelegateUsage; model?: string; toolCalls?: import('../delegate/contract').DelegateToolCallCounts }) => void) | null;

  /**
   * POO-486 P1-4: per-turn capability flags, ONE PER CONNECTOR FAMILY (the
   * Feishu trio / DingTalk pair / WeCom pair). Set by the session layer
   * before each turn — a family's tools are visible ONLY on turns whose
   * session's CURRENT space has THAT family connected (and the desktop
   * matrix holds). Every other turn fails closed without them.
   */
  allowFeishuConnectorTools: boolean;
  allowDingtalkConnectorTools: boolean;
  allowWecomConnectorTools: boolean;

  /**
   * POO-365: per-turn capability flag (rule 11): whether the in-app local
   * folder confirm card may be shown. Set by the session layer before each
   * turn — desktop sources on non-hidden, non-mini sessions ONLY (deliberately
   * WITHOUT the edit-popover exception of request_user_input). Every other
   * combination fails closed: the agent denies `local_folder_access` prompts
   * with the unattended guidance before any card is created. POO-412
   * (rule 13): in a non-ask mode, being true also lets personal-folder
   * access pass through the pipeline without a card. POO-425: when false the
   * agent additionally never consults nor applies remembered grants (session
   * folder memory or the project-level `remembered-grants.json`) — unattended
   * sessions see no memory at all.
   */
  allowLocalFolderAsking: boolean;

  /**
   * POO-365: bind the invocation source of the turn that is actually starting.
   * The agent collects explicit-designation paths (rule 01) and gates the
   * folder-card capability on HUMAN sources only (desktop / messaging /
   * automation); internal and spawn_session-originated turns never designate
   * and never ask.
   */
  setCurrentTurnInvocationSource(source: import('../../protocol/dto.ts').InvocationSource | null): void;

  /**
   * POO-365: inject the session's OWN project directory under
   * `~/Polo/项目文件` (resolved by the main process from the session's
   * ProductSpace/project binding). Own territory for the access-scope guard;
   * `null` = no local project dir (accesses to the project-files root stay
   * classified by the root rules). Enterprise/project isolation is decided
   * by the RESOLVER, not by the agent.
   */
  setLocalAccessProjectDir(path: string | null): void;

  /**
   * POO-365 (rule 08): attach the session-lived folder memory so "Always
   * Allow" on a folder card survives mid-session agent rebuilds and dies
   * with the session.
   */
  attachSessionFolderMemory(memory: import('../core/local-access-scope.ts').FolderMemory): void;

  /**
   * POO-425 (rule 05): bind the scope the persistent 「始终允许」 grants
   * belong to (project = space+project, else workspace). Called by the
   * SessionManager after agent creation; `null` disables persistent memory.
   */
  setRememberedGrantScope(scope: import('../core/remembered-grants.ts').RememberedGrantScope | null): void;

  /**
   * POO-358 (POL-379): per-turn capability flag — whether this turn may WRITE
   * the project's files & facts. Gates ONLY `upload_project_files` and
   * `project_context_suggest` visibility; search/read/inspect stay. The
   * probe-failure path answers true (the admin re-judges every call).
   */
  projectFilesWritable: boolean;

  /**
   * POO-450 (U6): per-turn capability flag — whether this turn may use the
   * file-editor session tools (`edit_file_at` / `open_file_in_sidebar`).
   * The SessionManager folds the whole visibility matrix (permission mode ×
   * named-file authorization × project write policy) into this one flag at
   * the eligibility boundary; the facade re-judges the grant per call.
   */
  allowFileEditAt: boolean;

  /**
   * Agent-native LLM query (also the call_llm transport). POO-134 uses it with
   * `isolation: 'no-tools'` for the independent completion verification — a
   * bare completion with no tools, MCP servers or settings.
   */
  queryLlm(request: import('../llm-tool.ts').LLMQueryRequest, options?: import('../llm-tool.ts').LLMQueryOptions): Promise<import('../llm-tool.ts').LLMQueryResult>;

  /**
   * POO-481 U5 (plan §4): answer one `plan_verify_request` on the worker
   * protocol (`plan_verify_response`). Optional — only the pi backend speaks
   * the plan-verification wire; the other backends never emit the request,
   * so the SessionManager guards on the method's presence.
   */
  respondPlanVerify?(response: { requestId: string; ok: boolean; verdict?: unknown; error?: string }): void;

  /**
   * POO-534 (plan §3.6): answer one `pre_deliver_verify_request` on the
   * worker protocol (`pre_deliver_verify_response`). Optional — only the pi
   * backend speaks the pre-delivery wire; the SessionManager guards on the
   * method's presence. `ok:true` + `overall:'passed'` also carries the
   * SKIPPED checks (budget / no time / goal covered) — a skipped check reads
   * as a pass on the worker side (FR-18: 回复里不提).
   */
  respondPreDeliverVerify?(response: { requestId: string; ok: boolean; verdict?: unknown; error?: string }): void;

  /** Called when a source config changes */
  onSourceChange: SourceChangeCallback | null;

  /** Called when permission mode changes */
  onPermissionModeChange: ((mode: PermissionMode) => void) | null;

  /** Called with debug messages */
  onDebug: ((message: string) => void) | null;

  /** Called when a source tool is used but source isn't active */
  onSourceActivationRequest: SourceActivationCallback | null;

  /**
   * Called when backend-specific authentication is required.
   * Replaces per-backend callbacks (onChatGptAuthRequired, onGithubAuthRequired).
   * The session layer wires this to surface auth warnings in the UI.
   */
  onBackendAuthRequired: ((reason: string) => void) | null;

  /** Called when agent requests spawning a new session */
  onSpawnSession: ((request: import('../base-agent.ts').SpawnSessionRequest) => Promise<import('../base-agent.ts').SpawnSessionResult>) | null;
}

/**
 * Configuration for creating a backend.
 */
export interface BackendConfig extends CoreBackendConfig {
  /**
   * Provider/SDK to use for this backend.
   * Determines which agent class is instantiated:
   * - 'anthropic' → ClaudeAgent (Anthropic SDK)
   * - 'pi' → PiAgent (Pi via @mariozechner/pi-coding-agent)
   */
  provider: AgentProvider;

  /**
   * Full provider type from LLM connection.
   * Includes compat variants and cloud providers.
   * Used for routing validation, credential lookup, etc.
   */
  providerType?: LlmProviderType;

  /**
   * Authentication mechanism from LLM connection.
   * Determines how credentials are retrieved and passed to the backend.
   */
  authType?: LlmAuthType;

  /**
   * @deprecated Use authType instead. Kept for backwards compatibility.
   */
  legacyAuthType?: 'api_key' | 'oauth_token';

  /** MCP token override (for testing) */
  mcpToken?: string;

  /**
   * Connection slug for credential routing.
   * Set by factory when creating from a connection.
   * Used to read/write credentials under the correct key.
   */
  connectionSlug?: string;

  /** Workspace-level automation system for user-defined SDK hooks (automations.json) */
  automationSystem?: AutomationSystem;

  /**
   * Opaque runtime payload resolved by backend drivers.
   * This keeps provider-specific runtime details out of the public config surface.
   */
  runtime?: Record<string, unknown>;
}
