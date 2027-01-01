/**
 * Session-Scoped Tools
 *
 * Tools that are scoped to a specific session. Each session gets its own
 * instance of these tools with session-specific callbacks and state.
 *
 * This file is a thin adapter that wraps the shared handlers from
 * @polo-ai/session-tools-core for use with the Claude SDK.
 *
 * All tool definitions, schemas, and handlers live in session-tools-core.
 * This adapter only handles:
 * - Session callback registry (per-session onPlanSubmitted, onAuthRequest, queryFn)
 * - Plan state management
 * - Claude SDK tool() wrapping with DOC_REF-enriched descriptions
 * - call_llm (backend-specific, not in registry)
 */

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import {
  defaultWorkspaceSessionStorage,
  type SessionStorage,
} from '../sessions/session-storage.ts';
import { DOC_REFS } from '../docs/index.ts';
import { createClaudeContext } from './claude-context.ts';
import { basename } from 'node:path';
// POO-361 (rule 05): session-tool argument rejections land in the diagnostic log.
import { reportSessionToolArgsRejected } from './session-tool-arg-diagnostics.ts';

// Import from session-tools-core: registry + schemas + base descriptions
import {
  ASSISTANT_HOST_TOOL_NAMES,
  SESSION_BACKEND_TOOL_NAMES,
  SESSION_TOOL_REGISTRY,
  getSessionToolDefs,
  TOOL_DESCRIPTIONS as BASE_DESCRIPTIONS,
  buildRenderUiToolDescription,
  // POO-533: the canonical delegate tool name + schema owner (card 5 mounts
  // the Claude-side registration on the same canonical def).
  DELEGATE_TOOL_NAME,
  // POO-361: metadata-key tolerance shared by both backends.
  stripUndeclaredPoloAiMetadata,
  // POO-498 (PA-CHAT): the project automations shared handlers.
  handleAutomationsCreate,
  handleAutomationsUpdate,
  handleAutomationsSetEnabled,
  // Types
  type ToolResult,
  type AuthRequest,
  type GenUiComponentDescriptor,
} from '@polo-ai/session-tools-core';
import { getGenUiComponentCatalog } from '../genui/component-catalog.ts';
import { createLLMTool, type LLMQueryRequest, type LLMQueryResult } from './llm-tool.ts';
import { createSpawnSessionTool, type SpawnSessionFn } from './spawn-session-tool.ts';
import { createBrowserTools, type BrowserPaneFns } from './browser-tools.ts';
import { executeAssistantHostTool, assistantHostToolsAvailable } from './assistant-host-tools.ts';
import { FEATURE_FLAGS } from '../feature-flags.ts';
import { getBrowserToolEnabled } from '../config/storage.ts';
// POO-614: the delegate description carries the effective official sub-agent
// roster; the roster signature rides the cache key (same generated text as
// the Pi channel — both assembly points call buildDelegateToolDescription on
// the canonical registry base text).
import { buildDelegateToolDescription } from './delegate/delegate-tool-description.ts';
import { listEffectiveOfficialSubAgents, officialSubAgentsSignature } from './delegate/library/official.ts';
import type { SubAgentDefinition } from './delegate/library/types.ts';

// Re-export types for backward compatibility
export type {
  CredentialInputMode,
  AuthRequestType,
  AuthRequest,
  AuthResult,
  CredentialAuthRequest,
  McpOAuthAuthRequest,
  GoogleOAuthAuthRequest,
  SlackOAuthAuthRequest,
  MicrosoftOAuthAuthRequest,
  GoogleService,
  SlackService,
  MicrosoftService,
} from '@polo-ai/session-tools-core';

// Re-export browser pane types for session manager wiring
export type { BrowserPaneFns } from './browser-tools.ts';

// ============================================================
// Session-Scoped Tool Callbacks (re-exported from dedicated registry module)
// ============================================================

// Re-export for all downstream consumers (index.ts, claude-agent.ts, pi-agent.ts, etc.)
export {
  type SessionScopedToolCallbacks,
  registerSessionScopedToolCallbacks,
  mergeSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
  installSessionScopedToolCallbackGuard,
  getSessionScopedToolCallbacks,
} from './session-scoped-tool-callback-registry.ts';

// Local imports for use within this file's factory function
import { getSessionScopedToolCallbacks, sessionAllowsProjectAutomations } from './session-scoped-tool-callback-registry.ts';
import { attachSessionSelfManagementBindings } from './session-self-management-bindings.ts';

/** Backend-executed session tools currently supported by the Claude adapter layer. */
export const CLAUDE_BACKEND_SESSION_TOOL_NAMES = new Set<string>([
  'call_llm',
  'spawn_session',
  'browser_tool',
  // POO-356 Plan A Step 3a: the use_tool dispatcher entry is Pi-side only —
  // the canonical registry declares it as a backend tool (parity guard), but
  // the Claude adapter never passes includeUseTool so the tool is never
  // VISIBLE here and needs no adapter wiring.
  'use_tool',
  // POO-286: main-assistant host tools — desktop-executed via the
  // executeAssistantHostTool thin wrappers (see getSessionScopedTools). The
  // canonical registry declares them as backend tools, so the parity guard
  // requires these names here whether or not the host executor is installed.
  'polo_image_generate',
  'polo_image_batch',
  'polo_publish_airdrop',
  // POO-498 (PA-CHAT): the project automations tools — executed in-process by
  // the shared handlers (handlers/project-automations.ts); the context
  // resolves the SessionManager-stamped facade via the self-management
  // bindings. The canonical registry declares them as backend tools, so the
  // parity guard requires these names here.
  'automations_create',
  'automations_update',
  'automations_set_enabled',
  // POO-533 换脑底座: the delegate tool is a backend tool in the canonical
  // registry (executed by the main-process coordinator via the agent's
  // runDelegate path), so the parity guard requires the name here — WITHOUT
  // it every Claude-channel session creation throws "Claude session tools
  // missing backend adapter implementations". POO-535 (card 5) wired the
  // Claude side: the adapter now passes allowDelegate per turn and mounts
  // the in-process delegate tool (its execution routes through the
  // delegateFn callback into the agent's stamped coordinator entry).
  'delegate',
]);

/**
 * Guardrail: ensure Claude adapter wiring stays in sync with backend-mode tools
 * declared in session-tools-core. Fail fast during setup instead of runtime drift.
 */
function assertClaudeBackendSessionToolParity(): void {
  const missing = [...SESSION_BACKEND_TOOL_NAMES].filter(
    (name) => !CLAUDE_BACKEND_SESSION_TOOL_NAMES.has(name),
  );

  if (missing.length > 0) {
    throw new Error(
      `Claude session tools missing backend adapter implementations: ${missing.join(', ')}`,
    );
  }
}

// ============================================================
// Plan State Management
// ============================================================

// Map of sessionId -> last submitted plan path (for retrieval after submission)
const sessionPlanFilePaths = new Map<string, string>();

/**
 * Get the last submitted plan file path for a session
 */
export function getLastPlanFilePath(sessionId: string): string | null {
  return sessionPlanFilePaths.get(sessionId) ?? null;
}

/**
 * Set the last submitted plan file path for a session
 */
export function setLastPlanFilePath(sessionId: string, path: string): void {
  sessionPlanFilePaths.set(sessionId, path);
}

/**
 * Clear plan file state for a session
 */
export function clearPlanFileState(sessionId: string): void {
  sessionPlanFilePaths.delete(sessionId);
}

// ============================================================
// Plan Path Helpers
// ============================================================

/**
 * Get the plans directory for a session
 */
export function getSessionPlansDir(
  workspacePath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.getPlansPath(workspacePath, sessionId);
}

/**
 * Check if a path is within a session's plans directory
 */
export function isPathInPlansDir(path: string, workspacePath: string, sessionId: string): boolean {
  const plansDir = getSessionPlansDir(workspacePath, sessionId);
  return path.startsWith(plansDir);
}

// ============================================================
// Tool Result Converter
// ============================================================

/**
 * Convert shared ToolResult to SDK format
 */
function convertResult(result: ToolResult): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  return {
    content: result.content.map(c => ({ type: 'text' as const, text: c.text })),
    ...(result.isError ? { isError: true } : {}),
  };
}

// ============================================================
// Cache for Session-Scoped Tools
// ============================================================

// Cache tools by session to avoid recreating them on every query.
// We cache the tools array (expensive to build) but NOT the MCP server wrapper,
// because createSdkMcpServer returns an MCP Server instance that holds transport
// state. The SDK's query() calls connect() on it, setting _transport. On the next
// query(), connect() is called again — but if the previous Query's subprocess hasn't
// fully exited yet, _transport is still set and connect() throws
// "Already connected to a transport". Creating a fresh server wrapper per query avoids this.
const sessionToolsCache = new Map<string, ReturnType<typeof tool>[]>();

/**
 * Invalidate ALL session tool caches (e.g., when a global setting like browserToolEnabled changes).
 * This forces tools to be rebuilt on the next message for every session.
 */
export function invalidateAllSessionToolsCaches(): void {
  sessionToolsCache.clear();
}

/**
 * Clean up cached tools for a session
 */
export function cleanupSessionScopedTools(sessionId: string): void {
  const prefix = `${sessionId}::`;
  for (const key of sessionToolsCache.keys()) {
    if (key.startsWith(prefix)) {
      sessionToolsCache.delete(key);
    }
  }
}

// ============================================================
// POO-503: automations visibility derivation + cache key (pure, exported for
// tests — the derivation and the key it feeds were previously untestable:
// the SDK MCP server re-registers every tool per instance, so a cached or
// rebuilt toolset is not observable through the returned server).
// ============================================================

/**
 * The automations_* tools ride the delegation-facade fact — an explicit
 * option wins; otherwise the callback registry is the single source of truth.
 */
export function deriveSessionAllowProjectAutomations(
  explicit: boolean | undefined,
  sessionId: string,
): boolean {
  return explicit ?? sessionAllowsProjectAutomations(sessionId);
}

/** Everything the session tools cache key is built from. */
export interface SessionScopedToolsCacheKeyParts {
  sessionId: string;
  sessionPath: string;
  allowRequestUserInput: boolean;
  allowRenderUi: boolean;
  allowGenerateApp: boolean;
  allowGoalUpdate: boolean;
  allowProjectContext: boolean;
  allowFeishuConnectorTools: boolean;
  allowDingtalkConnectorTools: boolean;
  allowWecomConnectorTools: boolean;
  projectFilesWritable: boolean;
  allowFileEditAt: boolean;
  allowProjectAutomations: boolean;
  allowHostTools: boolean;
  /** POO-533: the delegate tool's per-turn gate (a flip must rebuild). */
  allowDelegate: boolean;
  /** POO-552 (U6): the send_chat_file per-turn gate (a flip must rebuild). */
  allowChatFileSend: boolean;
  /** POO-566 D4: the request_plan_mode per-turn gate (a flip must rebuild). */
  allowPlanModeRequest: boolean;
  /** POO-667 C0: the 13 capability tools' per-turn gate (a flip must rebuild). */
  allowPoloCapabilities: boolean;
  /** POO-260 U-C6: the memory_search per-turn gate (a flip must rebuild). */
  allowMemoryTools: boolean;
  /** Catalog signature — a catalog change must rebuild the toolset. */
  renderUiCatalogKey: string;
  /**
   * POO-614: the official sub-agent roster signature baked into the delegate
   * description. `''` when the delegate tool is not armed — a roster change
   * must NOT rebuild an unarmed toolset.
   */
  officialSubAgentsKey: string;
}

/** The session tools cache key (pure; byte-identical to the inline template). */
export function sessionScopedToolsCacheKey(parts: SessionScopedToolsCacheKeyParts): string {
  return `${parts.sessionId}::${parts.sessionPath}::rui-${parts.allowRequestUserInput ? '1' : '0'}::gui-${parts.allowRenderUi ? '1' : '0'}::gap-${parts.allowGenerateApp ? '1' : '0'}::goal-${parts.allowGoalUpdate ? '1' : '0'}::pctx-${parts.allowProjectContext ? '1' : '0'}::cntf-${parts.allowFeishuConnectorTools ? '1' : '0'}::cntdk-${parts.allowDingtalkConnectorTools ? '1' : '0'}::cntw-${parts.allowWecomConnectorTools ? '1' : '0'}::pfw-${parts.projectFilesWritable ? '1' : '0'}::fea-${parts.allowFileEditAt ? '1' : '0'}::pa-${parts.allowProjectAutomations ? '1' : '0'}::host-${parts.allowHostTools ? '1' : '0'}::dlg-${parts.allowDelegate ? '1' : '0'}::cfs-${parts.allowChatFileSend ? '1' : '0'}::pmr-${parts.allowPlanModeRequest ? '1' : '0'}::cap-${parts.allowPoloCapabilities ? '1' : '0'}::mem-${parts.allowMemoryTools ? '1' : '0'}::cat-${parts.renderUiCatalogKey}::sa-${parts.officialSubAgentsKey}`;
}

// ============================================================
// Tool Descriptions (base from registry + Claude-specific DOC_REFS)
// ============================================================

const TOOL_DESCRIPTIONS: Record<string, string> = {
  ...BASE_DESCRIPTIONS,
  // Claude-specific enrichments with DOC_REFs
  config_validate: BASE_DESCRIPTIONS.config_validate + `\n\n**Reference:** ${DOC_REFS.sources}`,
  skill_validate: BASE_DESCRIPTIONS.skill_validate + `\n\n**Reference:** ${DOC_REFS.skills}`,
  mermaid_validate: BASE_DESCRIPTIONS.mermaid_validate + `\n\n**Reference:** ${DOC_REFS.mermaid}`,
  source_test: BASE_DESCRIPTIONS.source_test + `\n\n**Reference:** ${DOC_REFS.sources}`,
};

// ============================================================
// POO-535: shared Claude session-tool context factory
// ============================================================

/**
 * Build the Claude session-tool context (the SAME capability surface the
 * main session's toolset uses). POO-535: exported so the delegate brain's
 * main-process proxy execution route (ClaudeAgent.executeDelegateProxyTool)
 * invokes the canonical data-source handlers against THIS context instead of
 * a hand-rolled twin — the facades resolve AT TOOL-CALL TIME through the
 * callback registry, so a cached context stays live across capability flips.
 */
export function createClaudeSessionToolContext(
  sessionId: string,
  workspaceRootPath: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
  workingDirectory?: string,
  sessionDir?: string,
  workspaceId?: string,
): ReturnType<typeof createClaudeContext> {
  const ctx = createClaudeContext({
    sessionId,
    workspacePath: workspaceRootPath,
    workspaceId: workspaceId || basename(workspaceRootPath) || '',
    sessionStorage: storage,
    workingDirectory,
    // POO-205 C5-fix (§5 X7): the store directory wins over the workspace
    // layout — generate_app writes must land beside the session jsonl.
    ...(sessionDir ? { sessionDir } : {}),
    // Tool-call-time generation reader:
    // the handler invokes this SYNCHRONOUSLY at initiation and binds the
    // returned value immutably into the callback chain.
    getTurnGeneration: () => getSessionScopedToolCallbacks(sessionId)?.getTurnGeneration?.() ?? 0,
    // POO-196: facade read happens AT TOOL-CALL TIME (never cached here) —
    // the callback registry entry the backend registered/merged carries the
    // host-injected factory.
    getProjectContext: () => getSessionScopedToolCallbacks(sessionId)?.getProjectContext?.() ?? null,
    // POO-486 U2: the connector facade resolves at tool-call time.
    getConnectorTools: () => getSessionScopedToolCallbacks(sessionId)?.getConnectorTools?.() ?? null,
    // POO-667 C0 (C7-D1): the capability facade resolves at tool-call time —
    // same live registry read as the connector facade above.
    getCapabilityTools: () => getSessionScopedToolCallbacks(sessionId)?.getCapabilityTools?.() ?? null,
    // POO-450 (U6): same live factory read for the file-edit facade — the
    // session layer injects it through the callback registry; null/absent
    // fails the tools closed.
    getFileEditAt: () => getSessionScopedToolCallbacks(sessionId)?.getFileEditAt?.() ?? null,
    onPlanSubmitted: (planPath: string) => {
      setLastPlanFilePath(sessionId, planPath);
      const callbacks = getSessionScopedToolCallbacks(sessionId);
      // POO-565 U5: propagate the outcome (unattended vs awaiting review) —
      // the SubmitPlan handler awaits it and picks the tool result off it.
      return callbacks?.onPlanSubmitted?.(planPath);
    },
    // POO-565 review P2-11: forward the U8 plan-mode confirmation callback the
    // same way — without this the Claude-SDK context never sees the host's
    // callback and the (POO-566) request-plan-mode tool has no seam on this
    // path. No registered host callback fails CLOSED (declined), like every
    // other unattended entry.
    onPlanModeRequested: async (request: import('@polo-ai/session-tools-core').PlanModeRequestPayload) => {
      const callbacks = getSessionScopedToolCallbacks(sessionId);
      return await callbacks?.onPlanModeRequested?.(request) ?? { outcome: 'declined' as const };
    },
    onAuthRequest: (request: unknown) => {
      const callbacks = getSessionScopedToolCallbacks(sessionId);
      callbacks?.onAuthRequest?.(request as AuthRequest);
    },
    onQuestionRequested: (questions, generationAtRequest) => {
      // Propagate the promise: the tool handler awaits the durable handoff
      // (persist+flush+question_request) before reporting success.
      // `generationAtRequest` was snapshotted at tool-call initiation by
      // the handler — forward it as-is.
      const callbacks = getSessionScopedToolCallbacks(sessionId);
      return callbacks?.onQuestionRequested?.(questions, generationAtRequest);
    },
    // POO-331 S3: same promise-propagating discipline — the install tool
    // only reports the awaiting snapshot after the durable handoff landed.
    onAppDecisionRequested: (decision, generationAtRequest) => {
      const callbacks = getSessionScopedToolCallbacks(sessionId);
      return callbacks?.onAppDecisionRequested?.(decision, generationAtRequest);
    },
    onGoalUpdateReport: (report, generationAtRequest) => {
      // Same discipline as onQuestionRequested: the handler awaits the
      // host's durable accounting of the report, and the generation was
      // snapshotted at tool-call initiation by the handler.
      const callbacks = getSessionScopedToolCallbacks(sessionId);
      return callbacks?.onGoalUpdateReport?.(report, generationAtRequest);
    },
    // POO-361 (rule 05): a rejected session-tool call lands in the
    // diagnostic log, the same bridge the Pi backend uses. No model
    // accessor exists on this path (the callback registry carries none), so
    // the event goes without the model field.
    onArgsRejected: (info) => reportSessionToolArgsRejected(info),
  });

  // Attach session self-management bindings (lazy getters from callback registry)
  attachSessionSelfManagementBindings(ctx, sessionId);
  return ctx;
}

// ============================================================
// Main Factory Function
// ============================================================

/**
 * Options controlling which session tools are built for a query.
 */
export interface SessionScopedToolsOptions {
  /**
   * Register request_user_input (desktop interactive turns only). The value
   * participates in the cache key so toggling it between turns rebuilds tools.
   */
  allowRequestUserInput?: boolean;
  /**
   * Register render_ui (Generative UI inline cards; desktop interactive turns
   * with the generativeUI.inline toggle on). Participates in the cache key.
   */
  allowRenderUi?: boolean;
  /**
   * Register generate_app (Generative UI canvas apps; desktop interactive
   * turns with the generativeUI.canvas toggle on). Participates in the cache key.
   */
  allowGenerateApp?: boolean;
  /**
   * POO-104 model-side component index (§5.7): the enabled-component catalog
   * snapshot appended to render_ui's description (type + one-liner only —
   * never full schema documents). Description-only: the input schema keeps
   * validating the canonical builtin union regardless. Defaults to the host
   * runtime registry; participates in the cache key so a catalog change
   * rebuilds the toolset.
   */
  renderUiCatalog?: readonly GenUiComponentDescriptor[];
  /**
   * POO-134: register goal_update (structured goal reporting). Only turns that
   * BELONG to the session's active Goal set this; ordinary chat turns fail
   * closed. Participates in the cache key so a Goal turn and a chat turn never
   * share a toolset.
   */
  allowGoalUpdate?: boolean;
  /**
   * POO-196: register project_context_search / project_context_read. Only
   * turns whose session is bound to the CURRENTLY committed enterprise
   * project set this; every other turn fails closed. Participates in the
   * cache key so a project turn and a non-project turn never share a toolset.
   */
  allowProjectContext?: boolean;
  /**
   * POO-486 P1-4 (review round): the connector tools are gated PER FAMILY —
   * a turn sees exactly the families whose connector is connected for the
   * session's CURRENT space (the ONE-flag form left never-connected
   * connectors' tools visible). All default false — fail closed — and
   * each participates in the cache key so family flips never share a toolset.
   */
  allowFeishuConnectorTools?: boolean;
  allowDingtalkConnectorTools?: boolean;
  allowWecomConnectorTools?: boolean;
  /**
   * POO-358 (POL-379): register the two project WRITE tools
   * (upload_project_files / project_context_suggest) ONLY when the turn may
   * write the project's files & facts. Default true — a consumer that does
   * not know the flag keeps its exact previous tool set. Participates in the
   * cache key so a managers-only turn and a writable turn never share a
   * toolset.
   */
  projectFilesWritable?: boolean;
  /**
   * POO-450 (U6): register edit_file_at / open_file_in_sidebar ONLY on a turn
   * the session layer armed for file editing (safe mode never arms; ask mode
   * only with the named-file authorization; managers-policy members never).
   * Default false — fail closed. Participates in the cache key so an armed
   * turn and a bare turn never share a toolset.
   */
  allowFileEditAt?: boolean;
  /**
   * POO-503: register the automations_* tools (automations_create /
   * automations_update / automations_set_enabled). BOTH production callers
   * (this factory and PiAgent.buildSessionToolDefs) pass the value derived
   * from the callback registry (deriveSessionAllowProjectAutomations), so
   * the derive-if-omitted behavior effectively only covers hosts that pass
   * nothing — for them a session without a registry record now goes
   * INVISIBLE (no facade → no tools) rather than visible-but-refusing.
   * Participates in the cache key.
   */
  allowProjectAutomations?: boolean;
  /**
   * POO-533: register the delegate tool (one-shot sub-brain). Fail-closed —
   * the session layer arms it per turn only when ≥1 delegate tier is
   * configured and the session is neither hidden nor mini. POO-535 wired the
   * Claude adapter: ClaudeAgent now passes the per-turn flag here and the
   * backend-specific delegate tool mounts on armed turns. Participates in
   * the cache key.
   */
  allowDelegate?: boolean;
  /**
   * POO-552 (U6/D2): register send_chat_file (send one local file to this
   * session's bound chat). Fail-closed — the session layer arms it per turn
   * only when the workspace runs a message channel AND this session has a
   * CONNECTED media-capable binding. Participates in the cache key.
   */
  allowChatFileSend?: boolean;
  /**
   * POO-566 D4: register request_plan_mode (the proactive plan-mode
   * request). Fail-closed — the session layer arms it per turn ONLY for
   * desktop attended turns on a backend that can host the plan overlay; the
   * Claude backend and every unattended entry keep the tool invisible.
   * Participates in the cache key.
   */
  allowPlanModeRequest?: boolean;
  /**
   * POO-667 C0: register the 13 Polo capability tools (project lifecycle +
   * members + Feishu connector lifecycle). Fail-closed — the session layer
   * arms it per turn ONLY from the eligibility matrix (desktop main-session
   * turns bound to the CURRENT space; headless turns only when the caller is
   * a PAIRED CLI-driven turn). C0 passes the flag through; the stamping
   * (computeCapabilityToolsEligibility) arrives with C1, so every consumer
   * that omits it keeps its exact previous tool set. Participates in the
   * cache key so an armed turn and a bare turn never share a toolset.
   */
  allowPoloCapabilities?: boolean;
  /**
   * POO-260 U-C6: register memory_search (the read-only personal-memory
   * search). Fail-closed — the session layer arms it ONLY where the channel
   * is effective (logged in x operations on x user switch not off x space
   * fence); 未登录窗口 keeps the tool invisible. Participates in the cache key.
   */
  allowMemoryTools?: boolean;
  /**
   * POO-205 C5-fix (§5 X7): the session's ACTUAL store directory (a project
   * session's `project-sessions/<projectId>/sessions/<id>`). Forwarded to the
   * tool context verbatim so generate_app artifacts land beside the session's
   * own session.jsonl instead of the workspace-root layout the twin gates no
   * longer read. Absent → the legacy composition. Participates in the cache
   * key: the toolset is keyed by the real session path.
   */
  sessionDir?: string;
  /**
   * POO-614: the effective official sub-agent roster the delegate tool
   * description renders. Absent → the live read
   * ({@link listEffectiveOfficialSubAgents}): a roster change takes effect on
   * the next build (the cache key rides the roster signature). Production
   * callers omit this — it exists so tests can pin a roster without touching
   * the device-level admin cache file.
   */
  officialSubAgents?: readonly SubAgentDefinition[];
}

/**
 * Get or create session-scoped tools for a session.
 * Returns an MCP server with all session-scoped tools registered.
 *
 * All tools come from the canonical SESSION_TOOL_DEFS registry in session-tools-core,
 * except call_llm which is backend-specific.
 */
export function getSessionScopedTools(
  sessionId: string,
  workspaceRootPath: string,
  workspaceId?: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
  workingDirectory?: string,
  options?: SessionScopedToolsOptions,
): ReturnType<typeof createSdkMcpServer> {
  // POO-205 C5-fix (§5 X7): the host-provided store directory IS the session
  // path when present — the cache key and the context both key off it.
  const sessionPath = options?.sessionDir ?? storage.getSessionPath(workspaceRootPath, sessionId);
  // The capability flags are part of the cache key: a session switching between
  // desktop and non-desktop turns must rebuild its toolset (P0 contract).
  const allowRequestUserInput = options?.allowRequestUserInput ?? false;
  const allowRenderUi = options?.allowRenderUi ?? false;
  const allowGenerateApp = options?.allowGenerateApp ?? false;
  const allowGoalUpdate = options?.allowGoalUpdate ?? false;
  const allowProjectContext = options?.allowProjectContext ?? false;
  // POO-486 P1-4: the connector-family per-turn flags (cache key parts).
  const allowFeishuConnectorTools = options?.allowFeishuConnectorTools ?? false;
  const allowDingtalkConnectorTools = options?.allowDingtalkConnectorTools ?? false;
  const allowWecomConnectorTools = options?.allowWecomConnectorTools ?? false;
  const projectFilesWritable = options?.projectFilesWritable ?? true;
  // POO-450 (U6): the file-editor tools' per-turn armed flag (cache key part).
  const allowFileEditAt = options?.allowFileEditAt ?? false;
  // POO-503: the automations_* tools ride the delegation-facade fact —
  // present only where the host stamped a facade. An explicit option wins;
  // otherwise the callback registry is the single source of truth.
  const allowProjectAutomations = deriveSessionAllowProjectAutomations(options?.allowProjectAutomations, sessionId);
  // POO-533: the delegate tool's per-turn gate (cache key part; fail closed).
  const allowDelegate = options?.allowDelegate ?? false;
  // POO-552 (U6): the send_chat_file per-turn gate (cache key part; fail closed).
  const allowChatFileSend = options?.allowChatFileSend ?? false;
  // POO-566 D4: the request_plan_mode per-turn gate (cache key part; fail
  // closed — desktop attended turns on a plan-capable backend only).
  const allowPlanModeRequest = options?.allowPlanModeRequest ?? false;
  // POO-667 C0: the 13 capability tools' per-turn gate (cache key part;
  // fail closed — the stamping arrives with C1, C0 passes the flag only).
  const allowPoloCapabilities = options?.allowPoloCapabilities ?? false;
  // POO-260 U-C6: the memory_search per-turn gate (cache key part; fail
  // closed — the personal-memory channel effective only).
  const allowMemoryTools = options?.allowMemoryTools ?? false;
  // POO-286: main-assistant host tools (polo_image_generate / polo_image_batch
  // / polo_publish_airdrop) are visible only when the desktop host installed
  // the executor. Process-level static (plan D1/D16) — NOT a per-turn option,
  // so it never participates in per-turn drift re-registration.
  const allowHostTools = assistantHostToolsAvailable();
  const renderUiCatalog = options?.renderUiCatalog ?? getGenUiComponentCatalog().descriptors();
  // Catalog signature in the cache key: a catalog change (third-party install)
  // must rebuild the toolset so render_ui's description reflects it.
  const renderUiCatalogKey = renderUiCatalog.map(d => d.type).join(',');
  // POO-614: ONE live read per build — the SAME roster feeds the cache key and
  // the delegate description, so a cached toolset always matches its key. Not
  // armed → no read at all and an EMPTY key part: a roster change must never
  // rebuild a toolset that has no delegate tool.
  const officialSubAgents = options?.officialSubAgents
    ?? (allowDelegate ? listEffectiveOfficialSubAgents() : []);
  const officialSubAgentsKey = allowDelegate ? officialSubAgentsSignature(officialSubAgents) : '';
  const cacheKey = sessionScopedToolsCacheKey({
    sessionId,
    sessionPath,
    allowRequestUserInput,
    allowRenderUi,
    allowGenerateApp,
    allowGoalUpdate,
    allowProjectContext,
    allowFeishuConnectorTools,
    allowDingtalkConnectorTools,
    allowWecomConnectorTools,
    projectFilesWritable,
    allowFileEditAt,
    allowProjectAutomations,
    allowHostTools,
    allowDelegate,
    allowChatFileSend,
    allowPlanModeRequest,
    allowPoloCapabilities,
    allowMemoryTools,
    renderUiCatalogKey,
    officialSubAgentsKey,
  });

  // Return cached tools if available, but always create a fresh MCP server wrapper
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let tools: any[] | undefined = sessionToolsCache.get(cacheKey);
  if (!tools) {
    // Create Claude context with full capabilities (POO-535: extracted into
    // createClaudeSessionToolContext so the delegate brain's proxy execution
    // route shares the SAME surface).
    const ctx = createClaudeSessionToolContext(
      sessionId,
      workspaceRootPath,
      storage,
      workingDirectory,
      options?.sessionDir,
      workspaceId,
    );

    // Helper to create a tool from the canonical registry.
    // The `as any` on schema bridges a Zod generic-variance issue when .shape
    // types (ZodType<string>) flow into Record<string, ZodType<unknown>>.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function registryTool(name: string, schema: any) {
      const def = SESSION_TOOL_REGISTRY.get(name)!;
      // render_ui's description carries the dynamic component index (POO-104,
      // §5.7 two-layer index, model side): type + one-liner per enabled
      // component, appended to the canonical base description.
      const description = name === 'render_ui'
        ? buildRenderUiToolDescription(BASE_DESCRIPTIONS.render_ui, renderUiCatalog)
        : TOOL_DESCRIPTIONS[name] || def.description;
      // POO-361: the SDK validates tool() arguments against the zod object it
      // builds from this raw shape in STRIP mode — unknown root keys (both
      // metadata spellings, and everything else undeclared) are silently
      // dropped before this callback runs, so the canonical handler already
      // only ever sees schema-known keys. The strip below is defense in
      // depth: it keeps the "handler never sees UI metadata" contract true
      // even if the SDK's unknown-key behavior ever changes, and it also
      // covers direct handler invocations that bypass the SDK validation.
      const declaredKeys = Object.keys(schema) as readonly string[];
      return tool(name, description, schema, async (args: any) => {
        const cleanArgs = stripUndeclaredPoloAiMetadata(args ?? {}, declaredKeys);
        const result = await def.handler!(ctx, cleanArgs);
        return convertResult(result);
      }, def.readOnly ? { annotations: { readOnlyHint: true } } : undefined);
    }

    // Ensure backend-mode tool wiring is in sync with core metadata.
    assertClaudeBackendSessionToolParity();

    // Create tools from the canonical registry — all tools with handlers.
    // Tool visibility is centrally filtered in session-tools-core to avoid backend drift.
    tools = getSessionToolDefs({
      includeDeveloperFeedback: FEATURE_FLAGS.developerFeedback,
      allowRequestUserInput,
      allowRenderUi,
      allowGenerateApp,
      allowGoalUpdate,
      allowProjectContext,
      allowFeishuConnectorTools,
      allowDingtalkConnectorTools,
      allowWecomConnectorTools,
      projectFilesWritable,
      allowProjectAutomations,
      allowHostTools,
      allowDelegate,
      allowChatFileSend,
      // POO-566 D4: the plan-mode request rides its own per-turn gate —
      // fail closed, and the cache-key part makes a flip rebuild the toolset.
      allowPlanModeRequest,
      // POO-667 C0: the 13 capability tools ride their own per-turn gate —
      // fail closed, and the cache-key part makes a flip rebuild the toolset.
      allowPoloCapabilities,
      // POO-260 U-C6: memory_search rides the personal-memory channel fact —
      // fail closed, cache-key part makes a flip rebuild the toolset.
      allowMemoryTools,
    })
      .filter(def => def.handler !== null) // Skip backend-specific tools (call_llm)
      .map(def => registryTool(def.name, def.inputSchema.shape));

    // Add call_llm — backend-specific (not in registry handler)
    tools.push(
      createLLMTool({
        sessionId,
        sessionPath,
        getQueryFn: () => {
          const callbacks = getSessionScopedToolCallbacks(sessionId);
          return callbacks?.queryFn;
        },
      }),
    );

    // POO-535: the delegate tool joins the backend-specific registrations
    // (call_llm / spawn_session) — the canonical def carries handler: null, so
    // the filtered loop above never mounts it. The Claude-side execution entry
    // is the agent's session-stamped runDelegate (the main-process
    // coordinator), reached through the delegateFn callback. Registered ONLY
    // on a turn the session layer armed with allowDelegate — fail closed, and
    // the allowDelegate cache-key part makes a flip rebuild the toolset (H4).
    if (allowDelegate) {
      const delegateDef = SESSION_TOOL_REGISTRY.get(DELEGATE_TOOL_NAME);
      if (delegateDef) {
        // The `as any` on schema bridges the same Zod generic-variance issue
        // as registryTool above (the rule doesn't flag `.shape as any`, so
        // unlike registryTool this needs no directive).
        const delegateSchema = delegateDef.inputSchema.shape as any;
        // POO-614: the description carries the effective official sub-agent
        // roster (section appended by the C1 generator on the canonical base
        // text). The roster was captured once above and its signature is the
        // cache key's ::sa- part, so the cached toolset and its key can never
        // disagree. Same generator call the Pi assembly point makes.
        const delegateDescription = buildDelegateToolDescription(delegateDef.description, officialSubAgents);
        tools.push(
          tool(
            DELEGATE_TOOL_NAME,
            delegateDescription,
            delegateSchema,
            async (args: Record<string, unknown>) => {
              const delegateFn = getSessionScopedToolCallbacks(sessionId)?.delegateFn;
              if (!delegateFn) {
                // Unarmed turn / backend without the coordinator: plain words,
                // never an execution path (same fail-closed shape as Pi).
                return {
                  content: [{ type: 'text' as const, text: 'delegate is not available in this session. Do the work yourself instead of delegating.' }],
                  isError: true,
                };
              }
              try {
                // The structured return is the tool content (JSON) — the main
                // agent reads status/progress/conclusion/evidence from it.
                // RC-04/RC-05: it carries no model, cost, or token fields.
                const result = await delegateFn(args ?? {});
                return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: false };
              } catch (error) {
                // H7: a delegate failure NEVER rides the generic error channel —
                // it lands here as an ordinary tool error result for this call only.
                const msg = error instanceof Error ? error.message : String(error);
                return { content: [{ type: 'text' as const, text: `delegate failed: ${msg}` }], isError: true };
              }
            },
            delegateDef.readOnly ? { annotations: { readOnlyHint: true } } : undefined,
          ),
        );
      }
    }

    // Add spawn_session — backend-specific (not in registry handler)
    tools.push(
      createSpawnSessionTool({
        sessionId,
        getSpawnSessionFn: () => {
          const callbacks = getSessionScopedToolCallbacks(sessionId);
          return callbacks?.spawnSessionFn;
        },
      }),
    );

    // Add browser_* tools — backend-specific (requires BrowserPaneManager in Electron)
    // Gated by the "Built-in browser" setting so users with external browser tools
    // (Playwright, Puppeteer, etc.) can disable the built-in one.
    if (getBrowserToolEnabled()) {
      tools.push(
        ...createBrowserTools({
          sessionId,
          getBrowserPaneFns: () => {
            const callbacks = getSessionScopedToolCallbacks(sessionId);
            return callbacks?.browserPaneFns;
          },
          getFastDecider: () => {
            const callbacks = getSessionScopedToolCallbacks(sessionId);
            return callbacks?.browserFastDecider;
          },
        }),
      );
    }

    // POO-286: main-assistant host tools — backend-specific thin wrappers
    // around executeAssistantHostTool (single execution path, plan D2), same
    // shape as the browser tools above. Registered only when the desktop host
    // installed the executor (process-level static); the wrapper reads the
    // session's executeHostTool callback at CALL time, so a session that lost
    // its executor fails closed with an explicit "not available" text.
    if (allowHostTools) {
      // The `schema` param bridges the same Zod generic-variance issue as
      // registryTool above (`.shape` types flow into Record<string, ZodType<unknown>>).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const registerHostTool = (name: string, schema: any) => {
        const def = SESSION_TOOL_REGISTRY.get(name)!;
        return tool(name, def.description, schema, async (args: any) => {
          const result = await executeAssistantHostTool(sessionId, name, args ?? {});
          return {
            content: [{ type: 'text' as const, text: result.content }],
            ...(result.isError ? { isError: true } : {}),
          };
        });
      };
      for (const hostToolName of ASSISTANT_HOST_TOOL_NAMES) {
        const hostDef = SESSION_TOOL_REGISTRY.get(hostToolName);
        if (hostDef) {
          tools.push(registerHostTool(hostToolName, hostDef.inputSchema.shape));
        }
      }
    }

    // POO-498 (PA-CHAT): the project automations tools — backend-mode defs
    // with SHARED handlers in session-tools-core. The handler reads the
    // facade off the shared ctx (the self-management bindings resolve it
    // from the callback registry at call time), so a non-project session
    // fails closed with plain words. POO-503 review fix: registration now
    // follows the SAME derived gate as the def list above — these three
    // defs carry `handler: null` in the registry, so the `handler !== null`
    // filter never excluded them and the loop below used to register them
    // unconditionally. A session without the delegation facade (an
    // automation-run conversation and its spawn tree) now fails INVISIBLE
    // (the tools are not in its toolset at all), matching the Pi surface.
    if (allowProjectAutomations) {
      const automationsHandlerByName: Record<string, (ctx: import('@polo-ai/session-tools-core').SessionToolContext, args: never) => Promise<ToolResult>> = {
        automations_create: handleAutomationsCreate,
        automations_update: handleAutomationsUpdate,
        automations_set_enabled: handleAutomationsSetEnabled,
      };
      for (const [automationsName, automationsHandler] of Object.entries(automationsHandlerByName)) {
        const automationsDef = SESSION_TOOL_REGISTRY.get(automationsName);
        if (!automationsDef) continue;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const automationsSchema = automationsDef.inputSchema.shape as any;
        const declaredKeys = Object.keys(automationsSchema) as readonly string[];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        tools.push(tool(automationsName, automationsDef.description, automationsSchema, async (args: any) => {
          const cleanArgs = stripUndeclaredPoloAiMetadata(args ?? {}, declaredKeys);
          const result = await automationsHandler(ctx, cleanArgs as never);
          return convertResult(result);
        }));
      }
    }

    sessionToolsCache.set(cacheKey, tools);
  }

  // Always create a fresh MCP server wrapper to avoid "Already connected to a transport"
  // race condition when queries are sent back-to-back (see comment on sessionToolsCache).
  return createSdkMcpServer({
    name: 'session',
    version: '1.0.0',
    tools,
  });
}
