/**
 * Session Tools Core - Context Interface
 *
 * Defines the abstract context interface that the Claude (in-process SDK
 * MCP server) and Pi (host-side proxy execution) backends must provide.
 *
 * This enables writing tool handlers once and running them in both environments.
 */

import type {
  AuthRequest,
  ToolResult,
  SourceConfig,
  GoogleService,
  SlackService,
  MicrosoftService,
  McpSourceConfig,
} from './types.ts';
import type { RequestUserInputQuestionArgs } from './question-types.ts';
import type { GoalUpdateReport } from './goal-types.ts';
// POO-331 S3: the app-decision payload — data-only, host-stamped identity.
import type { AppDecisionRequest } from './chat-transfer-types.ts';
// POO-196 project context facade — interface canonicalized in its own module
// so handlers and tool-defs share one cycle-free source of truth.
import type { ProjectContextFacade } from './project-context-types.ts';
import type { PersonalMemoryChannelFacade } from './memory-types.ts';

// ============================================================
// Tool Argument Rejections (POO-361)
// ============================================================

/**
 * One session-tool argument rejection, after UI-metadata stripping and
 * strict validation. Observability payload only: the handler returns the
 * readable error to the model on its own; hosts forward this to the
 * diagnostic log / error mirror. Carries field NAMES and reason categories,
 * never argument values.
 */
export interface SessionToolArgsRejectedInfo {
  /** Canonical bare tool name (no `mcp__session__` prefix). */
  toolName: string;
  /** `unknown_keys` = at least one unrecognized key; `invalid` = everything else. */
  kind: 'unknown_keys' | 'invalid';
  /** Unrecognized key names (when kind is `unknown_keys`). */
  unknownKeys: string[];
  /** Every validation issue, formatted `path: message`. */
  issues: string[];
  /** UI-metadata keys that were stripped before validation. */
  strippedMetadataKeys: string[];
}

// ============================================================
// Source Credential Types
// ============================================================

/**
 * Loaded source with context for credential operations.
 * Note: guide field omitted as credential manager doesn't use it.
 */
export interface LoadedSource {
  config: SourceConfig;
  folderPath: string;
  workspaceRootPath: string;
  workspaceId: string;
}

// ============================================================
// Project Context Facade (POO-196)
// ============================================================

export type { ProjectContextFacade, ProjectContextSearchHit } from './project-context-types.ts';
export type {
  PersonalMemoryChannelFacade,
  MemoryRememberItem,
  MemoryRememberItemResult,
  MemoryRememberOutcome,
  MemoryForgetOutcome,
  MemorySearchToolHit,
  MemorySearchToolOutcome,
} from './memory-types.ts';

// ============================================================
// Callback Interface
// ============================================================

/**
 * POO-565 U5 (D17): outcome of a plan submission. The host tells the
 * SubmitPlan tool handler whether anyone can review the plan:
 * - `awaiting_review`: the plan was surfaced to a reviewer; the turn stops and
 *   waits for the accept/revise/discard decision.
 * - `unattended`: nobody on this session can review or approve plans — the
 *   handler returns the unattended notice as the tool result and the turn
 *   CONTINUES within the current permission settings.
 *
 * Defined here (structurally identical to shared's `PlanSubmitOutcome`) so
 * session-tools-core stays dependency-free — shared imports this package.
 */
export type PlanSubmitToolOutcome = { kind: 'awaiting_review' } | { kind: 'unattended' };

/**
 * POO-565 U8 (Q22): the payload the (POO-566) request-plan-mode tool hands to
 * the host callback, and the outcome it gets back. The host owns the ENTIRE
 * confirmation state machine — persistence, the 60s wait window, the
 * resolve/timeout branches; the tool only reports the outcome to the model:
 * - `entered`: the user chose 「先出计划再执行」 — plan mode is ON, the turn
 *   continues read-only.
 * - `declined`: the user chose 「直接执行」 (or the entry point is not
 *   desktop-eligible) — continue under the current permission settings.
 * - `feedback`: the user replied with a message instead — it rides the normal
 *   send path and the model must treat it as the user's feedback.
 * - `timeout`: nobody responded within the window — the host already
 *   interrupted the turn for the handoff; the result never reaches the model.
 *
 * Defined here (structurally stable, dependency-free) — shared re-exports.
 */
export interface PlanModeRequestPayload {
  requestId: string;
  reason: string;
}
export type PlanModeRequestOutcome =
  | { outcome: 'entered' }
  | { outcome: 'declined' }
  | { outcome: 'feedback' }
  | { outcome: 'timeout' };

/**
 * Callbacks for session tool operations. Claude resolves them through the
 * in-process callback registry; Pi resolves them through its host-side
 * SessionToolContext.
 */
export interface SessionToolCallbacks {
  /**
   * Called when a plan is submitted.
   * Claude: calls onPlanSubmitted callback.
   * POO-565 U5: MAY return the submission outcome (sync or async) —
   * `{kind:'unattended'}` makes the handler answer with the unattended notice
   * instead of the waiting text; void/absent = `awaiting_review`.
   */
  onPlanSubmitted(planPath: string): PlanSubmitToolOutcome | void | Promise<PlanSubmitToolOutcome | void>;

  /**
   * POO-565 U8 (Q22): called when the agent asks to enter plan mode
   * (POO-566 registers the requesting tool; this card owns the host state
   * machine behind the callback). The handler awaits the resolution — the
   * 60s window, a user action, or a timeout — and the outcome decides the
   * tool result. Optional — hosts without the confirmation state machine
   * leave it undefined and the tool fails closed.
   */
  onPlanModeRequested?(request: PlanModeRequestPayload): PlanModeRequestOutcome | Promise<PlanModeRequestOutcome>;

  /**
   * Called when authentication is requested.
   * Claude: calls onAuthRequest callback + forceAbort
   */
  onAuthRequest(request: AuthRequest): void;

  /**
   * Called when the agent requests structured user input via request_user_input.
   * Only invoked when the tool is registered (desktop interactive turns).
   * Implementations pause the current turn and wait for the user's answers.
   *
   * `generationAtRequest` is the processing generation of the turn that
   * issued the tool call — snapshotted by the tool handler AT TOOL-CALL
   * INITIATION (via {@link SessionToolContext.getTurnGeneration}) and carried
   * immutably through the chain, so the host can reject a late callback whose
   * turn was stopped/superseded before it executed.
   *
   * MAY return a Promise: the handler awaits it so the tool only reports
   * success ("waiting for user input") after the durable handoff has actually
   * completed — a rejection surfaces as a tool error instead.
   * Optional — backends without question support leave it undefined and the
   * handler degrades to a plain-text error.
   */
  onQuestionRequested?(questions: RequestUserInputQuestionArgs[], generationAtRequest: number): void | Promise<void>;

  /**
   * POO-331 S3: called when a chat-side write tool (install_project_skill
   * conflict, and later confirmation scenarios) needs the USER to decide in
   * the input box. The host registers a decision token around the opaque
   * `transferId`, builds the persisted QuestionRequest (identity is stamped
   * HERE — never by the tool layer), lands the durable handoff in a single
   * commit, and hands the turn over exactly like onQuestionRequested does.
   *
   * `generationAtRequest` follows the same discipline as onQuestionRequested:
   * snapshotted by the tool handler AT TOOL-CALL INITIATION and carried
   * immutably, so a late callback whose turn was stopped/superseded is
   * rejected by the host.
   *
   * MAY return a Promise: the handler awaits it — a rejection (mutex held,
   * persist failure) surfaces as a tool error and NO question is shown.
   * Optional — hosts without the app-decision chain leave it undefined and
   * the install tool degrades to an honest stop.
   */
  onAppDecisionRequested?(decision: AppDecisionRequest, generationAtRequest: number): void | Promise<void>;

  /**
   * POO-134: called when the agent files a structured goal_update report on a
   * Goal turn. The handler never writes Goal state — the host's GoalController
   * is the only authority, and it re-validates the report against the turn it
   * was captured on.
   *
   * `generationAtRequest` is the processing generation of the turn that issued
   * the tool call, snapshotted AT TOOL-CALL INITIATION (see
   * onQuestionRequested). Optional — sessions without an active Goal leave it
   * undefined and the handler fails closed.
   */
  onGoalUpdateReport?(report: GoalUpdateReport, generationAtRequest: number): void | Promise<void>;
}

// ============================================================
// File System Interface
// ============================================================

/**
 * File system abstraction for portability.
 * Allows mocking in tests and different implementations in different environments.
 */
export interface FileSystemInterface {
  /** Check if file/directory exists */
  exists(path: string): boolean;

  /** Read file as UTF-8 string */
  readFile(path: string): string;

  /** Read file as Buffer (for binary/images) */
  readFileBuffer(path: string): Buffer;

  /** Write file */
  writeFile(path: string, content: string): void;

  /** Check if path is a directory */
  isDirectory(path: string): boolean;

  /** List directory contents */
  readdir(path: string): string[];

  /** Get file stats */
  stat(path: string): { size: number; isDirectory(): boolean };
}

// ============================================================
// Credential Manager Interface
// ============================================================

/**
 * Credential manager abstraction.
 * Claude has full access to credential stores.
 * Other consumers (subprocesses) may have limited or no access (rely on the main process).
 */
export interface CredentialManagerInterface {
  /**
   * Check if a source has valid, non-expired credentials
   */
  hasValidCredentials(source: LoadedSource): Promise<boolean>;

  /**
   * Get the current access token for a source (null if expired/missing)
   */
  getToken(source: LoadedSource): Promise<string | null>;

  /**
   * Refresh the access token for a source
   */
  refresh(source: LoadedSource): Promise<string | null>;
}

// ============================================================
// Validator Interface
// ============================================================

/**
 * Config validation interface.
 * Claude uses full Zod validators from packages/shared.
 * Subprocess consumers use simplified validators from session-tools-core.
 */
export interface ValidatorInterface {
  validateConfig(): import('./types.js').ValidationResult;
  validateSource(workspaceRootPath: string, sourceSlug: string): import('./types.js').ValidationResult;
  validateAllSources(workspaceRootPath: string): import('./types.js').ValidationResult;
  validateStatuses(workspaceRootPath: string): import('./types.js').ValidationResult;
  validatePreferences(): import('./types.js').ValidationResult;
  validatePermissions(workspaceRootPath: string, sourceSlug?: string): import('./types.js').ValidationResult;
  validateAutomations(workspaceRootPath: string): import('./types.js').ValidationResult;
  validateToolIcons(): import('./types.js').ValidationResult;
  validateAll(workspaceRootPath: string): import('./types.js').ValidationResult;
  validateSkill(workspaceRootPath: string, skillSlug: string): import('./types.js').ValidationResult;
}

// ============================================================
// On-Demand Tool Loading (POO-349 U2b)
// ============================================================

/** One eligible on-demand session tool as surfaced by the per-turn catalog. */
export interface OnDemandEligibleTool {
  /** Canonical bare tool name (NO `mcp__session__` prefix), e.g. `render_ui`. */
  name: string;
  description: string;
}

/** One loaded skill detail returned by `load_tools({ skills })`. */
export interface OnDemandSkillDetail {
  slug: string;
  name: string;
  description: string;
  globs?: string[];
  readPath: string;
}

/**
 * POO-349 U2b: per-turn on-demand tool context, mounted by hosts that enable
 * context-on-demand tool loading (Pi backend with the `contextOnDemand` switch
 * on a supported API). Absent on every other host — the `load_tools` handler
 * fails closed with a clear error when this is missing.
 *
 * Names crossing this interface are canonical BARE names (`render_ui`); the
 * `mcp__session__` prefix is a Pi-wire detail that stays inside the backend.
 */
export interface OnDemandToolsContext {
  /**
   * The eligible on-demand tools of the CURRENT turn (after capability and
   * permission gating). Strictly the per-turn catalog: handlers must never
   * learn about tools outside this list.
   */
  getEligibleTools(): readonly OnDemandEligibleTool[];
  /**
   * Activate the named tools for the rest of this session. Unknown/never
   * eligible names are ignored by the host. Returns the canonical bare names
   * that were newly activated vs. ones that were already active. Activation
   * is order-preserving: existing entries never move.
   */
  activateTools(names: readonly string[]): { newlyActivated: string[]; alreadyActive: string[] };
  /**
   * POO-350 U3: load skill details by slug from the current turn's available
   * skill snapshot. Hosts that omit this callback degrade gracefully.
   */
  loadSkills?(slugs: readonly string[]): { found: OnDemandSkillDetail[]; missing: string[] };
  /**
   * POO-356 Plan A Step 3a: HOW a loaded tool definition reaches the model.
   * - 'header' (default, undefined included): activation — the host puts the
   *   definition into the next request's `body.tools` header.
   * - 'inline-schema': dispatcher — the load_tools RESULT TEXT carries the
   *   full description + input JSON Schema, and the model invokes the tool
   *   via `mcp__session__use_tool`; the header never changes.
   * Hosts that never set it keep the byte-identical header behavior.
   */
  deliveryMode?: 'header' | 'inline-schema';
  /**
   * POO-356 Plan A Step 3a: the full model-facing definition of ONE eligible
   * on-demand tool (bare name) for `deliveryMode: 'inline-schema'` — the
   * complete description (host supplements included) plus its JSON Schema as
   * converted for the wire. Returning undefined treats the name as
   * unavailable this turn (fail closed, same non-leaking echo as unknown
   * names). Only consulted when `deliveryMode` is 'inline-schema'.
   */
  getInlineToolSchema?(bareName: string): { description: string; inputSchema: Record<string, unknown> } | undefined;
  /**
   * POO-356 Plan A Step 3a: records the bare names whose schemas were just
   * delivered inline, so the host can RE-EMIT them after `/compact` (inline
   * schemas live in conversation messages that compaction removes — unlike
   * header tools, whose registration survives compaction). Optional: hosts
   * that do not need compaction re-emission omit it.
   */
  markSchemaDelivered?(bareNames: readonly string[]): void;
}

// ============================================================
// Session Tool Context
// ============================================================

/**
 * Main context interface for session tools.
 *
 * Backends create their own implementation of this interface:
 * - Claude: createClaudeContext() with direct access to Electron internals
 * - Pi: createClaudeContext() reused for host-side proxy execution
 */
export interface SessionToolContext {
  // ============================================================
  // Session Info
  // ============================================================

  /** Unique session identifier */
  sessionId: string;

  /** Absolute path to workspace folder (~/.polo-ai/workspaces/{id}) */
  workspacePath: string;

  /**
   * The processing generation of the turn currently executing tools in this
   * context. Read by tool handlers AT TOOL-CALL INITIATION (synchronously,
   * before any await) so the value can be bound immutably into callbacks —
   * never re-read from mutable state after a delay. Optional: hosts without generation tracking default to 0.
   */
  getTurnGeneration?: () => number;

  /**
   * POO-196: per-call re-authorized project context facade. Null/absent = the
   * turn is not in an authorized project session — the tools fail closed.
   * Read by the project_context_* handlers AT TOOL-CALL TIME so a session
   * that left the project fence mid-turn stops resolving immediately.
   */
  getProjectContext?: () => ProjectContextFacade | null;

  /**
   * POO-260 U-C6: per-call re-authorized personal-memory channel facade.
   * Null/absent = the memory channel is NOT effective (未登录窗口/运营未配/
   * 用户开关关) — the remember/forget routing keeps the exact pre-memory
   * behavior and memory_search answers unavailable. Read AT TOOL-CALL TIME.
   */
  getPersonalMemoryChannel?: () => PersonalMemoryChannelFacade | null;

  /**
   * POO-450 (U6): per-call re-authorized file-edit facade. Null/absent = the
   * turn was never armed as a file-edit turn (no named-file authorization, or
   * the host has no file-editor bridge) — the edit_file_at /
   * open_file_in_sidebar handlers fail closed. Read AT TOOL-CALL TIME so a
   * turn that lost its named-file grant mid-flight stops resolving.
   */
  getFileEditAt?: () => import('./file-edit-types.ts').FileEditAtFacade | null;

  /**
   * POO-486 U2: per-call re-authorized connector facade. Null/absent = the
   * current session's space has no connected Feishu instance (or the host has
   * no connector bridge) — the connector_* handlers fail closed. Read AT
   * TOOL-CALL TIME so a disconnect mid-session stops resolving immediately.
   */
  getConnectorTools?: () => import('./connector-tools-types.ts').ConnectorToolsFacade | null;

  /**
   * POO-498 (PA-CHAT): per-call project automations facade. Null/absent = the
   * session is not a managed project conversation (or the host has no
   * automations bridge) — the automations_* handlers fail closed. Read AT
   * TOOL-CALL TIME so a session leaving its project scope stops resolving.
   */
  getProjectAutomations?: () => import('./project-automations-types.ts').ProjectAutomationsFacade | null;

  /**
   * POO-667 C0: per-call capability facade — the ONE audited entry into the
   * capability registry (invokeCapability, C1). Null/absent = the turn has
   * no capability authorization (non-desktop / unbound / unpaired headless
   * turn, or the host has no registry bridge) — all 13 capability tool
   * handlers fail closed with plain words. Same shape as getConnectorTools:
   * read AT TOOL-CALL TIME so a mid-turn demotion (pair revoked, space
   * switched, plan mode armed) stops resolving immediately. C0 ships the
   * contract only — production injection arrives with C1.
   */
  getCapabilityTools?: () => import('./capability-types.ts').CapabilityToolsFacade | null;

  /**
   * POO-361: invoked when a session tool rejects its arguments (strict
   * validation after UI-metadata stripping). Observability only — the
   * handler still returns the readable error to the model itself, and a
   * throwing implementation is ignored by the callers. Optional: hosts
   * without diagnostic wiring simply omit it.
   */
  onArgsRejected?: (info: SessionToolArgsRejectedInfo) => void;

  /** Path to sources folder within workspace */
  get sourcesPath(): string;

  /** Path to skills folder within workspace */
  get skillsPath(): string;

  /** Path to session's plans folder */
  plansFolderPath: string;

  /** Working directory (project root) for the session, if set */
  workingDirectory?: string;

  // ============================================================
  // Callbacks (transport-agnostic)
  // ============================================================

  callbacks: SessionToolCallbacks;

  // ============================================================
  // File System
  // ============================================================

  fs: FileSystemInterface;

  // ============================================================
  // Validators (optional - may use basic or full)
  // ============================================================

  validators?: ValidatorInterface;

  // ============================================================
  // Optional Capabilities
  // ============================================================

  /**
   * Get credential manager for source authentication checks.
   * Only available in Claude (has keychain access).
   */
  credentialManager?: CredentialManagerInterface;

  /**
   * Load a source config from the workspace.
   */
  loadSourceConfig(sourceSlug: string): SourceConfig | null;

  /**
   * Save a source config to the workspace.
   */
  saveSourceConfig?(source: SourceConfig): void;

  /**
   * Infer Google service from URL.
   */
  inferGoogleService?(url?: string): GoogleService | undefined;

  /**
   * Infer Slack service from URL.
   */
  inferSlackService?(url?: string): SlackService | undefined;

  /**
   * Infer Microsoft service from URL.
   */
  inferMicrosoftService?(url?: string): MicrosoftService | undefined;

  /**
   * Check if Google OAuth is configured.
   */
  isGoogleOAuthConfigured?(clientId?: string, clientSecret?: string): boolean;

  // ============================================================
  // Icon Management (for source_test)
  // ============================================================

  /**
   * Check if a value is a URL that can be used as an icon.
   */
  isIconUrl?(value: string): boolean;

  /**
   * Download an icon from URL to the source folder.
   * Returns the path to the cached icon, or null if download failed.
   */
  downloadSourceIcon?(sourceSlug: string, iconUrl: string): Promise<string | null>;

  /**
   * Derive a service URL from a source config (for favicon fetching).
   */
  deriveServiceUrl?(source: SourceConfig): string | null;

  /**
   * Get a high-quality logo URL from a service URL.
   */
  getHighQualityLogoUrl?(serviceUrl: string, slug: string): Promise<string | null>;

  /**
   * Download an icon to a specific destination path.
   */
  downloadIcon?(destPath: string, url: string, tag: string): Promise<string | null>;

  // ============================================================
  // MCP Connection Validation (for source_test)
  // ============================================================

  /**
   * Validate a stdio MCP connection by spawning the command.
   */
  validateStdioMcpConnection?(config: StdioMcpConfig): Promise<StdioValidationResult>;

  /**
   * Validate an HTTP/SSE MCP connection.
   */
  validateMcpConnection?(config: HttpMcpConfig): Promise<McpValidationResult>;

  // ============================================================
  // API Testing (for source_test)
  // ============================================================

  /**
   * Test an API source connection with full credential handling.
   */
  testApiSource?(source: SourceConfig): Promise<ApiTestResult>;

  /**
   * Test a Google source (OAuth token validation).
   */
  testGoogleSource?(source: SourceConfig): Promise<ApiTestResult>;

  // ============================================================
  // Preferences (for update_user_preferences)
  // ============================================================

  /**
   * Submit developer feedback. Injected by each backend:
   * - Claude: writes JSON files to ~/.polo-ai/feedback/
   * - Pi: could send over IPC or write directly
   */
  submitFeedback?(feedback: import('./types.ts').DeveloperFeedback): void;

  /**
   * Update user preferences. Injected by each backend:
   * - Claude: calls updatePreferences() from config/preferences.ts
   * - Pi: calls updatePreferences() from config/preferences.ts
   */
  updatePreferences?(updates: Record<string, unknown>): void;

  // ============================================================
  // Session Self-Management (for set_session_labels, etc.)
  // ============================================================

  /** Set labels on a session. Defaults to current session if no ID given. Injected by backend. */
  setSessionLabels?(sessionId: string | undefined, labels: string[]): void | Promise<void>;

  /** Set status on a session. Defaults to current session if no ID given. Injected by backend. */
  setSessionStatus?(sessionId: string | undefined, status: string): void | Promise<void>;

  /** Get detailed info about a session. Defaults to current session if no ID given. Injected by backend. */
  getSessionInfo?(sessionId?: string): SessionInfo | null;

  /** List sessions in the workspace with pagination. Injected by backend. */
  listSessions?(options?: ListSessionsOptions): ListSessionsResult;

  /** Resolve label display names to IDs against configured labels. Injected by backend. */
  resolveLabels?(labels: string[]): ResolvedLabelsResult;

  /** Resolve a status display name to its ID against configured statuses. Injected by backend. */
  resolveStatus?(status: string): ResolvedStatusResult;

  // ============================================================
  // Inter-Session Messaging
  // ============================================================

  /** Send a message to another session. Injected by backend (SessionManager). */
  sendAgentMessage?(sessionId: string, message: string, attachments?: Array<{ path: string; name?: string }>): Promise<void>;

  // ============================================================
  // Task Pub/Sub (POO-126)
  // ============================================================

  /**
   * Subscribe this session to another session's task events. Injected by
   * backend (SessionManager → TaskSubscriptionManager). When a matching
   * event arrives, the workspace wakes THIS session with an injected message.
   */
  subscribeTask?(args: {
    targetSessionId: string;
    events?: Array<'status_changed' | 'completed' | 'failed' | 'custom'>;
    statuses?: string[];
    instruction?: string;
    mode?: 'once' | 'persistent';
    expiresAtMs?: number;
  }): Promise<{ ok: true; subscriptionId: string; message: string } | { ok: false; error: string }>;

  /** Remove one of this session's subscriptions. */
  unsubscribeTask?(subscriptionId: string): Promise<{ ok: boolean; error?: string }>;

  /** List subscriptions. scope 'all' is workspace-wide, 'mine' is this session's. */
  listTaskSubscriptions?(scope: 'mine' | 'all'): Promise<{
    ok: true;
    subscriptions: Array<{
      id: string;
      targetSessionId: string;
      events: string[];
      statuses?: string[];
      mode: string;
      instruction?: string;
      fireCount: number;
      source?: string;
    }>;
  } | { ok: false; error: string }>;

  /**
   * Emit a task event for the CURRENT session (a session cannot forge
   * another session's events). Wakes subscribed sessions.
   */
  emitTaskEvent?(args: { type: 'completed' | 'failed' | 'custom'; detail?: string }): Promise<{
    ok: boolean;
    error?: string;
    subscriberCount?: number;
  }>;

  /**
   * Activate a source in the running session: add to enabledSourceSlugs,
   * build its MCP/API servers, apply to the agent.
   *
   * Only available in backends that run alongside SessionManager (Claude in-process, Pi subprocess).
   * Other consumers leave this undefined — callers should degrade gracefully (restart required).
   *
   * `availability` is always `'next-turn'` when activation succeeds: both Claude SDK
   * (frozen `mcpServers` at `query()` start) and Pi (subprocess reloads proxy tools
   * on the next `handlePrompt`) require the current turn to end before new tools
   * are callable. The backend handles this via the existing source_activated + auto_retry
   * machinery — the current turn is aborted and the renderer resends the user's
   * original message with a `[{slug} activated]` suffix.
   */
  activateSourceInSession?(sourceSlug: string): Promise<{
    ok: boolean;
    reason?: string;
    availability?: 'next-turn';
  }>;

  // ============================================================
  // Messaging Gateway (for list/unbind messaging channels)
  // ============================================================

  /** Get messaging bindings for a session. Injected by backend when messaging is configured. */
  getMessagingBindings?(sessionId: string): Array<{
    platform: string;
    channelId: string;
    /** Telegram supergroup forum topic id; undefined for DMs / non-Telegram. */
    threadId?: number;
    channelName?: string;
    enabled: boolean;
  }>;

  /** Unbind messaging channels from a session. Returns count of removed bindings. */
  unbindMessagingChannel?(sessionId: string, platform?: string): number;

  /**
   * POO-552 (U6/D2): the `send_chat_file` execution entry — ALWAYS bound to
   * the CURRENT session's own messaging binding (no channel parameter
   * exists on the tool). Injected by the backend from the callback
   * registry; the session layer owns the path boundary, rate limit and
   * managed-callback guard, then forwards to the messaging registry.
   * Absent = the tool fails closed with plain words.
   */
  sendChatFile?(input: { path: string; caption?: string }): Promise<import('./chat-file-types.ts').ChatFileSendResult>;

  // ============================================================
  // Session Paths (for transform_data / render_template)
  // ============================================================

  /**
   * Absolute path to the session directory.
   * Used by transform_data for resolving input files.
   */
  sessionPath?: string;

  /**
   * Absolute path to the session's data directory.
   * Used by transform_data and render_template for output files.
   */
  dataPath?: string;

  /**
   * Live state of the generativeUI.inline feature toggle, read by the
   * render_ui handler AT TOOL-CALL TIME so a mid-session disable takes
   * effect on the next call (registration gating stays per-turn). Optional:
   * hosts without capability plumbing omit it and rely on registration-time
   * gating only.
   */
  isRenderUiEnabled?: () => boolean;

  /**
   * Live state of the generativeUI.canvas feature toggle, read by the
   * generate_app handler AT TOOL-CALL TIME so a mid-session disable takes
   * effect on the next call (registration gating stays per-turn). Optional:
   * hosts without capability plumbing omit it and rely on registration-time
   * gating only.
   */
  isGenerateAppEnabled?: () => boolean;

  /**
   * P1-3 canvas app data channel: push a freshly written app data file to the
   * app's mounted card(s) as a ui_state message. Electron-only — hosts
   * without a canvas surface leave it undefined and the update_app_data
   * handler degrades to write-to-disk only (the content is injected on the
   * card's next attach). The receiving side re-validates the path through
   * the session data/ fence; this callback never persists anything.
   */
  notifyCanvasAppDataUpdated?: (appId: string, dataPath: string) => number | void;

  /**
   * POO-349 U2b: on-demand tool loading context (the load_tools backing).
   * Mounted per host that enables context-on-demand loading; absent on every
   * other host and the load_tools handler fails closed accordingly.
   */
  onDemandTools?: OnDemandToolsContext;

  /** Restrict tool subprocess environments for a CLI one-shot Thread. */
  credentialIsolation?: boolean;
}

// ============================================================
// Session Self-Management Types — Resolution
// ============================================================

/** Result of resolving label names/IDs against configured labels. */
export interface ResolvedLabelsResult {
  /** Resolved label IDs (ready to store) */
  resolved: string[];
  /** Labels that couldn't be matched to any configured label */
  unknown: string[];
  /** All valid label IDs (for error messages) */
  available: string[];
  /**
   * Optional per-input rejection reason, keyed by the original input string.
   * Populated by `resolveSessionLabels()` from `@polo-ai/shared/labels`.
   * Handlers use this to build clearer errors (e.g. "label X doesn't accept a value").
   */
  reasons?: Record<string, string>;
}

/** Result of resolving a status name/ID against configured statuses. */
export interface ResolvedStatusResult {
  /** Matched status ID, or null if unknown */
  resolved: string | null;
  /** All valid status IDs (for error messages) */
  available: string[];
}

// ============================================================
// Session Self-Management Types
// ============================================================

/** Full metadata for a single session (returned by get_session_info). */
export interface SessionInfo {
  id: string;
  name: string;
  /** POO-526: the conversation's project id — `null` outside a project.
   *  Optional on the type (back-compat providers/tests may omit it) but the
   *  SessionManager provider always emits the key. */
  projectId?: string | null;
  labels: string[];
  status: string;
  permissionMode: string;
  createdAt: number;
  updatedAt?: number;
  workingDirectory?: string;
  llmConnection?: string;
  model?: string;
  isActive: boolean;
}

/** Compact session summary (returned by list_sessions). */
export interface SessionListItem {
  id: string;
  name: string;
  labels: string[];
  status: string;
  createdAt: number;
}

/** Options for list_sessions filtering and pagination. */
export interface ListSessionsOptions {
  status?: string;
  label?: string;
  search?: string;
  sortBy?: 'recent' | 'name' | 'status';
  limit?: number;
  offset?: number;
}

/** Paginated result from list_sessions. */
export interface ListSessionsResult {
  total: number;
  returned: number;
  sessions: SessionListItem[];
}

// ============================================================
// MCP Validation Types
// ============================================================

/**
 * Config for stdio MCP connection validation
 */
export interface StdioMcpConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * Config for HTTP/SSE MCP connection validation.
 * Derived from McpSourceConfig to stay in sync automatically (DRY).
 *
 * `accessToken` is the resolved OAuth / bearer token for sources whose
 * credential lives in the credential store (no `headerNames`). The probe
 * forwards it to the underlying impl, which builds an
 * `Authorization: Bearer …` header — matching the runtime path.
 */
export type HttpMcpConfig = Required<Pick<McpSourceConfig, 'url'>>
  & Pick<McpSourceConfig, 'authType' | 'headers' | 'headerNames' | 'transport'>
  & { accessToken?: string };

/**
 * Result from stdio MCP validation
 */
export interface StdioValidationResult {
  success: boolean;
  error?: string;
  toolCount?: number;
  toolNames?: string[];
  serverName?: string;
  serverVersion?: string;
}

/**
 * Result from HTTP MCP validation
 */
export interface McpValidationResult {
  success: boolean;
  error?: string;
  needsAuth?: boolean;
  toolCount?: number;
  toolNames?: string[];
  serverName?: string;
  serverVersion?: string;
}

/**
 * Result from API source test
 */
export interface ApiTestResult {
  success: boolean;
  status?: number;
  error?: string;
  hint?: string;
}

// ============================================================
// Context Factory Helpers
// ============================================================

/**
 * Create a basic file system implementation using Node.js fs.
 */
export function createNodeFileSystem(): FileSystemInterface {
  // Dynamic import to work in both environments
  const fs = require('node:fs');

  return {
    exists: (path: string) => fs.existsSync(path),
    readFile: (path: string) => fs.readFileSync(path, 'utf-8'),
    readFileBuffer: (path: string) => fs.readFileSync(path),
    writeFile: (path: string, content: string) => fs.writeFileSync(path, content, 'utf-8'),
    isDirectory: (path: string) => fs.existsSync(path) && fs.statSync(path).isDirectory(),
    readdir: (path: string) => fs.readdirSync(path),
    stat: (path: string) => {
      const stats = fs.statSync(path);
      return {
        size: stats.size,
        isDirectory: () => stats.isDirectory(),
      };
    },
  };
}
