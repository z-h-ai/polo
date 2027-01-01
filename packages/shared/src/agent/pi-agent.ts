import { MANAGED_TOOL_UNSUPPORTED, isManagedFileTool } from './tool-execution-policy';
/**
 * Pi Backend (Subprocess RPC Client)
 *
 * Thin subprocess client for the Pi coding agent. Spawns a pi-agent-server
 * subprocess and communicates via JSONL over stdin/stdout.
 *
 * The subprocess runs the Pi SDK (@mariozechner/pi-coding-agent) in-process,
 * handles tool wrapping, permission enforcement, and LLM queries.
 * This file manages subprocess lifecycle, JSONL protocol, event forwarding,
 * and proxy tool routing for MCP/API sources.
 *
 * Auth is API key based. Keys are retrieved from the credential manager
 * and passed to the subprocess during initialization.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { chmodSync, mkdirSync } from 'node:fs';
import type { AgentEvent } from '@polo-ai/core/types';
import type { FileAttachment } from '../utils/files.ts';
import { attachmentPromptLines } from './attachment-prompt-lines.ts';
import { getProxyEnvVars } from '../config/proxy-env.ts';
import { createSafeRuntimeEnvironment } from '../utils/runtime-env.ts';

import type {
  BackendConfig,
  BackendRuntimeUpdate,
  ChatOptions,
  SdkMcpServerConfig,
} from './backend/types.ts';

export function buildPiSubprocessEnvironment(input: {
  invocationScoped: boolean;
  privateHome?: string;
  envOverrides?: Record<string, string>;
  awsEnv?: Record<string, string>;
  sessionDir?: string;
  debug?: boolean;
  /** When true, strip ANTHROPIC_* / OPENAI_* credential env vars inherited
   *  from the host shell so the Pi subprocess routes exclusively through the
   *  invocation credential proxy instead of falling back to a stale key. */
  stripCredentialEnv?: boolean;
}): NodeJS.ProcessEnv {
  if (input.invocationScoped) {
    if (!input.privateHome) {
      throw new Error('Invocation-scoped Pi runtime requires a private home');
    }
    mkdirSync(input.privateHome, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(input.privateHome, 0o700);
    return createSafeRuntimeEnvironment(process.env, {
      HOME: input.privateHome, // real-config-exempt: HOME 指向 invocation 私有 home（mkdtemp），子进程 homedir() 随之隔离
      USERPROFILE: input.privateHome,
      ...(input.sessionDir ? { POLO_AI_SESSION_DIR: input.sessionDir } : {}),
      POLO_AI_DEBUG: input.debug ? '1' : '0',
    });
  }

  const baseEnv = input.stripCredentialEnv
    ? stripCredentialEnvVars(process.env)
    : process.env;
  return {
    ...baseEnv,
    ...getProxyEnvVars(),
    ...input.envOverrides,
    ...input.awsEnv,
    ...(input.sessionDir ? { POLO_AI_SESSION_DIR: input.sessionDir } : {}),
    POLO_AI_DEBUG: input.debug ? '1' : '0',
  };
}

/** Env var prefixes whose inherited values must not leak into a custom-endpoint
 *  Pi subprocess — they cause the Anthropic/OpenAI SDK inside pi-coding-agent to
 *  bypass the credential proxy and call the default upstream with a stale key. */
const CREDENTIAL_ENV_PREFIXES = [
  'ANTHROPIC_',
  'OPENAI_',
] as const;

function stripCredentialEnvVars(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const stripped: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (CREDENTIAL_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) continue;
    stripped[key] = value;
  }
  return stripped;
}
import { AbortReason } from './backend/types.ts';
import { getBackendRuntime } from './backend/internal/driver-types.ts';
import { SourceActivationDrainController } from './source-activation-drain.ts';

import type { PermissionMode } from './mode-manager.ts';
import type { ThinkingLevel } from './thinking-levels.ts';

// Import models from centralized registry
import { getModelById } from '../config/models.ts';
// POO-533 换脑底座：call_llm 并入的档位解析（审查高 9）。
// POO-568：压缩自动化运营开关（信封落盘+自动瘦身），经 init 消息下发 worker。
import { getAdminDelegatePolicy, getAdminCompactionAutomation } from '../config/storage.ts';
// POO-534 阻塞 3：call_llm 补充说明的 delegate 指针与换脑指引段同一分支。
import { hasAnyTierConfigured } from '../admin/delegate-policy.ts';
import { TURN_RUNTIME_FLAGS } from '../turn-runtime-flags.ts';
import { resolveDelegateModel } from './delegate/tier-resolution.ts';
// POO-614: the delegate description carries the effective official sub-agent
// roster — same generator call as the Claude assembly point (base text from
// the canonical SESSION_TOOL_REGISTRY via getToolDefsAsJsonSchema), and the
// roster signature drives register_tools re-registration drift.
import { buildDelegateToolDescription } from './delegate/delegate-tool-description.ts';
import { listEffectiveOfficialSubAgents, officialSubAgentsSignature } from './delegate/library/official.ts';
import type { SubAgentDefinition } from './delegate/library/types.ts';
import { getPiProviderBaseUrl } from '../config/models-pi.ts';

// BaseAgent provides common functionality
import { BaseAgent } from './base-agent.ts';
import type { Workspace } from '../config/storage.ts';

// Event adapter
import { PiEventAdapter } from './backend/pi/event-adapter.ts';
import { EventQueue } from './backend/event-queue.ts';

// System prompt for Polo AI context
import { formatProjectContextSystemAppend, getSystemPrompt } from '../prompts/system.ts';
import { getCoAuthorPreference } from '../config/preferences.ts';

// Credential manager for token storage
import { getCredentialManager } from '../credentials/manager.ts';
import {
  startInvocationCredentialProxy,
  type InvocationCredentialProxy,
} from '../credentials/invocation-credential-proxy.ts';

// ChatGPT OAuth token refresh (used when Pi routes ChatGPT auth)
import { refreshChatGptTokens } from '../auth/chatgpt-oauth.ts';

// Session-scoped tool callbacks (for SubmitPlan, source auth, etc.)
import {
  registerSessionScopedToolCallbacks,
  mergeSessionScopedToolCallbacks,
  setLastPlanFilePath,
  getSessionScopedToolCallbacks,
} from './session-scoped-tools.ts';
import { sessionAllowsProjectAutomations, sessionMemoryChannelActive } from './session-scoped-tool-callback-registry.ts';
import { attachSessionSelfManagementBindings } from './session-self-management-bindings.ts';

// Session tool proxy definitions (for registering with subprocess)
import { getSessionToolProxyDefs, SESSION_TOOL_NAMES, type SessionToolProxyDef } from './backend/pi/session-tool-defs.ts';

// POO-286: main-assistant host tools (polo_image_generate / polo_image_batch /
// polo_publish_airdrop) — single execution entry shared with the Claude adapter.
import { assistantHostToolsAvailable, executeAssistantHostTool, isAssistantHostToolName } from './assistant-host-tools.ts';

// Session tool registry (for executing proxy tool calls)
import {
  SESSION_BACKEND_TOOL_NAMES,
  SESSION_TOOL_REGISTRY,
  GOAL_UPDATE_TOOL_NAME,
  PROJECT_CONTEXT_TOOL_NAME_SET,
  CONNECTOR_FEISHU_TOOL_NAME_SET,
  // POO-667 C0: the 13 capability tools — dispatch-time guard below re-checks
  // the per-turn gate for stale registrations / use_tool dispatches.
  CAPABILITY_TOOL_NAME_SET,
  CONNECTOR_DINGTALK_TOOL_NAME_SET,
  CONNECTOR_WECOM_TOOL_NAME_SET,
  LOAD_TOOLS_TOOL_NAME,
  USE_TOOL_TOOL_NAME,
  USE_TOOL_TOOL_NAME_PREFIXED,
  SESSION_TOOL_NAME_PREFIX,
  ON_DEMAND_RESIDENT_TOOL_NAMES,
  isOnDemandResidentBareName,
  formatInlineToolSchemaEntry,
  unwrapUseToolInvocation,
  buildToolCatalog,
  // POO-361: metadata-key tolerance for use_tool-dispatched arguments.
  sessionToolDeclaredKeys,
  stripUndeclaredPoloAiMetadata,
  type ToolResult as SessionToolResult,
  type OnDemandToolsContext,
  type OnDemandSkillDetail,
  // POO-498 (PA-CHAT): the project automations tools — backend-executed with
  // shared handlers; the context resolves the SessionManager-stamped facade.
  isProjectAutomationsToolName,
  handleAutomationsCreate,
  handleAutomationsUpdate,
  handleAutomationsSetEnabled,
  // POO-533 换脑底座: the delegate tool (one-shot sub-brain).
  DELEGATE_TOOL_NAME,
  // POO-566 D4: the proactive plan-mode request tool.
  REQUEST_PLAN_MODE_TOOL_NAME,
} from '@polo-ai/session-tools-core';
import { formatStableSkillCatalog } from './canonical-skill-discovery.ts';
import { createClaudeContext, type SessionToolContext } from './claude-context.ts';
// POO-361 (rule 05): session-tool argument rejections land in the diagnostic log.
import { reportSessionToolArgsRejected } from './session-tool-arg-diagnostics.ts';
// POO-590: local-only tool usage counters (exposure/load/call) — one JSONL
// line per event in the session's own store directory. Never an outbound
// channel; the sink seam is injectable (TU-03 fault injection).
import { createJsonlFileToolUsageSink, TOOL_USAGE_LOG_FILENAME, type ToolUsageEvent, type ToolUsageKind, type ToolUsageOutcome, type ToolUsageSink } from './tool-usage-log.ts';
// POO-438: managed-desktop spawns may adopt the prewarmed subprocess; the
// adoption outcome lands in the diagnostic log — a boolean plus, since the
// final arbitration, a fixed `reason` token for every refusal/fallback.
import { writeDiagEvent } from '../diagnostics/diag-log.ts';
import { acquirePiSubprocess, hasMismatchedWarmPiSubprocess, WARM_PI_PROFILE_MANAGED_DESKTOP } from './pi-warm-process.ts';
import { getPermissionModeDiagnostics, getPlanMode } from './mode-manager.ts';

// POO-349 U2b: context-on-demand gating. The interceptor-support predicate
// comes STRICTLY from the side-effect-free registry module — never from
// unified-network-interceptor.ts (see no-interceptor-import-in-host.test.ts).
import { isPiApiSupportedByInterceptor } from '../pi-context-registry.ts';

// call_llm pre-execution pipeline

// McpClientPool for source tool proxying (centralized pool from main process)
import type { McpClientPool } from '../mcp/mcp-pool.ts';

// Path utilities
import { join } from 'path';
import { homedir } from 'os';

// Session storage (plans folder path)

// Error typing
import { isSessionWorkerExitText, parseError, sessionWorkerExitedError, type AgentError } from './errors.ts';

// Centralized PreToolUse pipeline
import { runPreToolUseChecks, type PreToolUseCheckResult } from './core/pre-tool-use.ts';
import {
  applyPermissionDecision,
  isUnattendedGatedPromptType,
  permissionDenialReason,
  requestDeniedReason,
  unattendedRequestReason,
  type ApplyPermissionDecisionInput,
} from './core/permission-decision.ts';
import type { PermissionGrantOptions } from '@polo-ai/core/types';
import type { RememberedGrant } from './core/remembered-grants.ts';
import { getRtkPath } from './core/rtk-detector.ts';
import { getRtkEnabled, getBrowserToolEnabled, getContextStablePrefixEnabled, getContextOnDemandSetting, type ContextOnDemandSetting } from '../config/storage.ts';
import type { RtkContext } from './core/rtk-rewrite.ts';

// POO-356 review: runtime mirror of the send_developer_feedback feature gate
// (session-tool-defs.ts reads the SAME flag at registration time).
import { FEATURE_FLAGS } from '../feature-flags.ts';

// Workspace slug extraction for skill qualification
import { extractWorkspaceSlug } from '../utils/workspace.ts';

// LLM tool types
import { LLM_QUERY_TIMEOUT_MS, type LLMQueryRequest, type LLMQueryOptions, type LLMQueryResult } from './llm-tool.ts';
import { executeBrowserToolCommand, formatScreenshotSavedPreview } from './browser-tool-runtime.ts';
import { saveBinaryResponse } from '../utils/binary-detection.ts';

// POO-349 U2b: Pi SDK model catalog lookup for the on-demand gating (which
// API does the current model speak?).
import { getModels } from '@mariozechner/pi-ai';
import type { KnownProvider } from '@mariozechner/pi-ai';

// ============================================================
// POO-438 — the warm-adoption refusal vocabulary (final arbitration)
// ============================================================

/**
 * Why a send's spawn did NOT end up on the prewarmed managed-desktop child
 * (the `reason` of the `agent_warm_adopted` diag record). Fixed machine
 * tokens only — never free text, never a path or a fingerprint (privacy
 * posture unchanged; orchestrator-approved enum). A TRUE adoption carries no
 * `reason` field at all.
 *
 *   - unauthorized         — the spawn had no explicit
 *                            mayAdoptWarmPiSubprocess authorization (or was
 *                            CLI-scoped, which never adopts);
 *   - custom_endpoint      — a USER custom endpoint (no managed billing):
 *                            never adopts the pooled child;
 *   - bedrock              — a Bedrock provider: its AWS env can never
 *                            match the pooled child;
 *   - no_warm_child        — the pool was empty when this spawn asked;
 *   - fingerprint_mismatch — the pool held a live child for a DIFFERENT
 *                            spawn shape (kept for its own profile);
 *   - handshake_failed     — an adopted child failed its init handshake;
 *                            the send cold-started its fallback.
 */
export type AgentWarmAdoptedReason =
  | 'unauthorized'
  | 'custom_endpoint'
  | 'bedrock'
  | 'no_warm_child'
  | 'fingerprint_mismatch'
  | 'handshake_failed';

// ============================================================
// POO-349 U2b — pure on-demand helpers (exported for unit tests)
// ============================================================

/** Structural slice of the backend runtime payload the helpers read. */
export interface PiRuntimeModelApiHint {
  customEndpoint?: { api?: string } | undefined;
  piAuthProvider?: string | undefined;
  /**
   * POO-354: mirrors `BackendRuntimePayload.baseUrl` (managed polo-space
   * endpoints, pi_compat admin connections). Declared for structural
   * compatibility; the on-demand router deliberately does NOT consult it —
   * a custom/managed endpoint is identified by `customEndpoint` alone.
   */
  baseUrl?: string | undefined;
}

/**
 * Resolve the Pi API the current model speaks (pure).
 *
 * - A custom endpoint's `api` wins outright (it IS the routing answer).
 * - Otherwise, with a standard Pi auth provider, strip the `pi/` prefix Polo
 *   adds to model ids and look the model up in the @mariozechner/pi-ai
 *   catalog (by id or name) to read its `api`.
 * - Anything unresolvable returns undefined → treated as "not supported".
 */
export function resolvePiModelApi(
  runtime: PiRuntimeModelApiHint | null | undefined,
  modelId: string,
): string | undefined {
  if (!runtime) return undefined;
  if (runtime.customEndpoint?.api) return runtime.customEndpoint.api;
  const provider = runtime.piAuthProvider;
  if (!provider) return undefined;
  const bareModelId = modelId.startsWith('pi/') ? modelId.slice('pi/'.length) : modelId;
  if (!bareModelId) return undefined;
  try {
    const models = getModels(provider as KnownProvider);
    const match = models.find(model => model.id === bareModelId || model.name === bareModelId);
    return match?.api;
  } catch {
    // Provider unknown to the SDK catalog — treat as unresolved.
    return undefined;
  }
}

// ============================================================
// POO-354 — provider-aware on-demand routing (pure, for unit tests)
// ============================================================

/** GLM family leaf names: `glm…`, `chatglm…` followed by end/separator/digit
 * (so `glm-5.3`, `glm5`, `chatglm-6b` match; `glmu` does not). */
const ON_DEMAND_GLM_LEAF_PATTERN = /^(?:glm|chatglm)(?:$|[-_.\d])/;
/** Verified-first-party DeepSeek leaf names (`deepseek`, `deepseek-v4-pro`,
 * `deepseek-reasoner` — but NOT `deepseek-r1-distill-…`, denied separately). */
const ON_DEMAND_DEEPSEEK_LEAF_PATTERN = /^deepseek(?:$|[-_.\d])/;
/** Vendor path prefixes that identify the GLM family upstream. */
const ON_DEMAND_GLM_VENDOR_PREFIXES = ['z-ai', 'zai', 'zhipu', 'zhipuai'];

export interface ResolveContextOnDemandInput {
  /** The resolved tri-state config value (see getContextOnDemandSetting). */
  setting: ContextOnDemandSetting;
  /** Structural slice of the backend runtime payload (null = unknown). */
  runtime: PiRuntimeModelApiHint | null | undefined;
  /** The current model id, with or without the `pi/` prefix. */
  modelId: string;
}

/**
 * HOW the on-demand context flow executes for a model (POO-357 Plan A Step 3b).
 *
 * - `'off'` — the flow is inactive entirely (no load_tools, default prompt).
 * - `'native'` — POO-354 header-tail on-demand: loaded tools expand
 *   `body.tools[]` mid-session (safe on tail-append cache providers).
 * - `'dispatcher'` — the GO_V1 fixed-header full dispatcher validated by the
 *   POO-355 spike on `glm-5.3-flash` (12/12 behavior, 10/10 first-try Zod,
 *   2.47× cold-start reduction, −56.3% replay miss): `body.tools[]` is frozen
 *   to the resident set (load_tools / use_tool / request_user_input), loaded
 *   tool schemas ride the load_tools result text and per-turn
 *   `<preloaded_tool_schemas>`, and every non-resident invocation goes through
 *   `mcp__session__use_tool`.
 */
export type PiOnDemandMode = 'off' | 'native' | 'dispatcher';

/**
 * Decide the on-demand context EXECUTION MODE for THIS setting + runtime +
 * model (POO-354 router, extended by POO-357 Plan A Step 3b with the GLM
 * dispatcher route from the POO-355 spike's GO_V1 verdict).
 *
 * Precedence, top to bottom (first match wins):
 *
 * 1. Setting gate — `false` disables outright; only `true` / `'auto'` may
 *    proceed.
 * 2. Interceptor-API gate (applies to BOTH `true` and `'auto'`) — the model's
 *    Pi API must be one the request-header filter handles
 *    (anthropic-messages / openai-completions / openai-responses family).
 *    Google/Bedrock models and unresolvable APIs fail closed: their requests
 *    are not intercepted, so unloaded tools would be silently uncallable.
 * 3. Model normalization — strip the `pi/` prefix, lowercase, split on `/`.
 *    Empty segments (e.g. `deepseek//chat`) are malformed: under `'auto'`
 *    that fails closed; under explicit `true` the id is not GLM-shaped, so
 *    the POO-354 behavior is preserved (the user's explicit override still
 *    activates every interceptor-supported model — as `'native'`).
 * 4. GLM family (leaf `glm…` / `chatglm…`, or vendor prefix `z-ai` / `zai` /
 *    `zhipu` / `zhipuai` — the Z.ai gateway may serve any family member, so
 *    its vendor path routes like GLM too) → `'dispatcher'` under BOTH
 *    `'auto'` and explicit `true`: GLM invalidates the prompt cache on
 *    mid-turn tool expansion (POO-346), so the only safe native shape is the
 *    frozen `body.tools[]` the dispatcher provides (spike GO_V1).
 *    - Custom/managed endpoint (`customEndpoint.api` set — polo-space-* and
 *      `pi_compat`): always routes GLM to the dispatcher.
 *    - Standard Pi: only the first-party GLM gateway providers (`zai`,
 *      `zhipu`); third-party GLM listings (e.g. `openrouter` + `z-ai/glm-5`)
 *      stay `'off'` under `'auto'` — unverified relays are not trusted with
 *      the on-demand flow. Explicit `true` overrides this to `'dispatcher'`
 *      (explicit opt-in must never fall back into the cache-regressing
 *      native header expansion).
 * 5. Explicit `true` (non-GLM) — the user takes over routing for every
 *    interceptor-supported model → `'native'` (POO-354 behavior unchanged).
 * 6. `'auto'` non-GLM denylist — distilled variants (`…distill…`) are not
 *    first-party DeepSeek models → `'off'`.
 * 7. `'auto'` verified allowlist — verified first-party DeepSeek only
 *    (`deepseek[-_.\d…]` leaf, ≤ 2 path segments, vendor prefix `deepseek`
 *    or none) → `'native'`:
 *    - Branch A, custom/managed endpoint (`customEndpoint.api` set — covers
 *      polo-space-* managed connections and `pi_compat` admin connections;
 *      mirrors resolvePiModelApi's strict `customEndpoint?.api` check):
 *      the endpoint IS the routing answer, so `piAuthProvider`/`baseUrl` are
 *      ignored.
 *    - Branch B, standard Pi connection: requires BOTH the `deepseek` auth
 *      provider AND a verified DeepSeek model — Anthropic, OpenAI,
 *      OpenRouter, Fireworks, Groq, Kimi, MiniMax, Xiaomi, Z.ai, Copilot,
 *      … all fail closed.
 *    Everything else (gpt-5, Claude via Pi, MiniMax, unlisted ids, …) stays
 *    `'off'` under `'auto'`.
 */
export function resolveContextOnDemandMode(input: ResolveContextOnDemandInput): PiOnDemandMode {
  // 1. Setting gate.
  if (input.setting !== true && input.setting !== 'auto') return 'off';

  // 2. Interceptor-API gate (both `true` and `'auto'`).
  const api = resolvePiModelApi(input.runtime, input.modelId);
  if (!isPiApiSupportedByInterceptor(api)) return 'off';

  // 3. Model normalization (GLM detection must run under explicit `true`
  //    too — `true` on a GLM model has to land on the dispatcher, not on the
  //    cache-regressing native header expansion).
  const bare = input.modelId.trim().replace(/^pi\//i, '');
  const normalized = bare.toLowerCase();
  const rawSegments = normalized.split('/');
  const hasEmptySegment = rawSegments.some(s => !s);
  const leaf = rawSegments[rawSegments.length - 1]!;
  const vendorPrefix = rawSegments.length >= 2 ? rawSegments[0] : undefined;
  const isGlmModel = !hasEmptySegment
    && (ON_DEMAND_GLM_LEAF_PATTERN.test(leaf)
      || (vendorPrefix !== undefined && ON_DEMAND_GLM_VENDOR_PREFIXES.includes(vendorPrefix)));

  // 4. GLM family → the fixed-header full dispatcher (spike GO_V1).
  if (isGlmModel) {
    // Explicit `true` routes ANY interceptor-supported GLM (zai standard Pi,
    // openrouter listings, …) to the dispatcher: `true` must never re-enable
    // GLM's native mid-turn header mutation.
    if (input.setting === true) return 'dispatcher';
    // Branch A: custom/managed endpoint — the endpoint decides the API, so
    // the auth provider and baseUrl are noise (polo-space-* routes DeepSeek
    // and GLM alike through `piAuthProvider: 'openai'` on 127.0.0.1). The
    // check mirrors resolvePiModelApi exactly (`customEndpoint.api` — an
    // api-less endpoint there falls through to the provider catalog, so
    // Branch A must too).
    if (Boolean(input.runtime?.customEndpoint?.api)) return 'dispatcher';
    // Branch B: standard Pi — only the first-party GLM gateway providers.
    return input.runtime?.piAuthProvider === 'zai' || input.runtime?.piAuthProvider === 'zhipu'
      ? 'dispatcher'
      : 'off';
  }

  // 5. Explicit user override (non-GLM): every interceptor-supported model is
  //    on, in the POO-354 native header-tail shape.
  if (input.setting === true) return 'native';

  // 6. 'auto' non-GLM denylist — distilled variants.
  if (leaf.includes('distill')) return 'off';

  // 7. 'auto' verified allowlist — first-party DeepSeek only.
  const isVerifiedDeepSeek = rawSegments.length <= 2
    && ON_DEMAND_DEEPSEEK_LEAF_PATTERN.test(leaf)
    && (vendorPrefix === undefined || vendorPrefix === 'deepseek');
  // Branch A: custom/managed endpoint (see step 4 for why provider/baseUrl
  // are noise here).
  if (Boolean(input.runtime?.customEndpoint?.api)) return isVerifiedDeepSeek ? 'native' : 'off';
  // Branch B: standard Pi connection — provider must be DeepSeek too.
  return input.runtime?.piAuthProvider === 'deepseek' && isVerifiedDeepSeek ? 'native' : 'off';
}

/**
 * POO-354 boolean view of {@link resolveContextOnDemandMode}, kept for
 * backward compatibility (POO-357 Step 3b): the flow is active in BOTH
 * execution shapes — `'native'` (DeepSeek header-tail) and `'dispatcher'`
 * (GLM fixed-header `use_tool`) — and inactive only on `'off'`.
 */
export function resolveContextOnDemandForModel(input: ResolveContextOnDemandInput): boolean {
  return resolveContextOnDemandMode(input) !== 'off';
}

/**
 * Scan the turn's texts (user message + inlined skill bodies/directives) for
 * mentions of catalog tools and return their canonical `mcp__session__<name>`
 * names in the STABLE catalog order (deduplicated).
 *
 * Matching is word-boundary on both sides (lookarounds exclude alphanumerics
 * and underscore), so Chinese text glued to the name ("用render_ui画个卡片"),
 * English spaces and backticks all match, while `render_ui_extra` or the tail
 * of `mcp__session__render_ui_old` do not. Both bare (`render_ui`) and
 * prefixed (`mcp__session__render_ui`) forms count as a mention. System
 * prompts are never passed in by the caller — only turn texts are scanned.
 * Input names are bare catalog names; output names are canonical (prefixed).
 */
export function extractMentionedSessionTools(
  texts: readonly string[],
  eligibleToolNames: readonly string[],
): string[] {
  if (texts.length === 0 || eligibleToolNames.length === 0) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const bareName of eligibleToolNames) {
    if (seen.has(bareName)) continue;
    const escaped = bareName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mentionPattern = new RegExp(`(?<![A-Za-z0-9_])(?:mcp__session__)?${escaped}(?![A-Za-z0-9_])`);
    if (texts.some(text => typeof text === 'string' && mentionPattern.test(text))) {
      seen.add(bareName);
      found.push(`${SESSION_TOOL_NAME_PREFIX}${bareName}`);
    }
  }
  return found;
}

/**
 * Strip system-injected blocks from an assembled turn message before
 * mention-preload scanning (POO-349 U2b, defensive second layer — review
 * item 2).
 *
 * BaseAgent.chat hands PiAgent the texts that MAY be scanned as an explicit
 * chatImpl option (`mentionScanTexts`: the user's text plus the explicitly
 * triggered skill directive / inlined skill bodies). This helper guarantees
 * that even if an assembled `message` ever reaches the scanner, the
 * system-injected blocks never preload tools on their own:
 *
 * - `<native_skill_discovery>` advertises bundled Skills whose descriptions
 *   name session tools (polo-create-app's description mentions
 *   `render_ui` / `generate_app`) — a plain "你好" must never preload them.
 * - `<skill_catalog>` (provider-side catalogs) lists skill/tool names.
 * - `<skill_hints>` (POO-350 U3) quotes skill descriptions for the same
 *   reason — BaseAgent.chat keeps it out of the scan texts; this strip is the
 *   defensive second layer.
 * - `<sub_agents>` (POO-559 card D) is the brain-library catalog appended at
 *   the turn tail — it lists distilled sub-agent names/labels and must never
 *   preload session tools on its own (same system-injected-block discipline).
 * - `<active_tools>` (POO-349 CTX-04 follow-up) is appended AFTER scanning
 *   and only ever names tools that are already active, so it can never add a
 *   preload — stripped here so a replayed turn carrying one stays a no-op.
 * - `<preloaded_tool_schemas>` (POO-357 Step 3b, dispatcher mode) carries the
 *   schemas the host preloaded for PREVIOUS turns — its tool names must never
 *   re-trigger a mention preload on a replayed/branched message.
 * - `<branch_seed_context>` / `<session_transfer_summary>` /
 *   `<conversation_recovery>` / `<session_recovery_context>` replay past
 *   transcript that no longer reflects THIS turn's intent.
 */
export function extractPreloadScannableText(rawMessage: string): string {
  return rawMessage
    .replace(/<native_skill_discovery>[\s\S]*?<\/native_skill_discovery>/g, ' ')
    .replace(/<skill_catalog>[\s\S]*?<\/skill_catalog>/g, ' ')
    .replace(/<skill_hints>[\s\S]*?<\/skill_hints>/g, ' ')
    .replace(/<sub_agents>[\s\S]*?<\/sub_agents>/g, ' ')
    .replace(/<active_tools>[\s\S]*?<\/active_tools>/g, ' ')
    .replace(/<preloaded_tool_schemas>[\s\S]*?<\/preloaded_tool_schemas>/g, ' ')
    .replace(/<branch_seed_context>[\s\S]*?<\/branch_seed_context>/g, ' ')
    .replace(/<session_transfer_summary>[\s\S]*?<\/session_transfer_summary>/g, ' ')
    .replace(/<conversation_recovery>[\s\S]*?<\/conversation_recovery>/g, ' ')
    .replace(/<session_recovery_context>[\s\S]*?<\/session_recovery_context>/g, ' ');
}

/**
 * POO-349 CTX-04 follow-up: the per-turn, append-only hint naming the
 * on-demand session tools that ALREADY ride this turn's request header.
 *
 * `<tool_catalog>` and the compact prompt's load pointers are static text, so
 * neither can say which tools are loaded RIGHT NOW — and glm-5.3-flash read
 * "render_ui is in the catalog" as "not loaded yet" even with
 * `mcp__session__render_ui` sitting in its tool list (2/2 redundant
 * `load_tools` round trips; each one is another exposure to a provider-side
 * cache miss). This block answers that question explicitly, per turn:
 *
 * - names only — the full definitions stay in the request header (the
 *   U2b-revision contract: no definition block in the message);
 * - appended to the END of the user message, so it never touches the stable
 *   system-prompt prefix or any earlier message (cache-neutral);
 * - lists the non-resident tools of `prompt.activeSessionTools` in header
 *   order, covering mention preload, earlier `load_tools` / CTX-05 loads and
 *   post-compaction re-injection alike;
 * - empty — and therefore absent — when nothing on demand is active or the
 *   flow is off, so those turns assemble byte-for-byte as before.
 */
export function formatActiveToolsHint(activeOnDemandNames: readonly string[]): string {
  if (activeOnDemandNames.length === 0) return '';
  return [
    '<active_tools>',
    `Already loaded in this turn — their full definitions are in your tool list, so call these directly by name and do NOT call ${LOAD_TOOLS_TOOL_NAME} for them: ${activeOnDemandNames.join(', ')}`,
    'At the start of this turn no other <tool_catalog> tool was loaded; load any other tool you need with load_tools first.',
    '</active_tools>',
  ].join('\n');
}

/**
 * The model-facing user message of ONE turn (POO-349 CTX-04 follow-up,
 * extracted for unit tests): attachments, then the message, then the
 * <active_tools> hint, then — POO-357 Step 3b, dispatcher mode only — the
 * <preloaded_tool_schemas> block LAST. An empty hint or block contributes no
 * bytes at all — no separator, no trailing newline — so a turn without loaded
 * on-demand tools (and every turn while the flow is off) is byte-identical to
 * before.
 */
export function buildTurnUserMessage(
  attachmentParts: readonly string[],
  message: string,
  activeToolsHint: string,
  preloadedSchemasBlock: string = '',
): string {
  return [...attachmentParts, message, activeToolsHint, preloadedSchemasBlock].filter(Boolean).join('\n\n');
}

/**
 * Request-local activation collector for one tool_execute_request (POO-349
 * U2b): names (canonical, prefixed) that THIS request newly loaded. Lives in
 * the request's closure — parallel requests never share it.
 */
interface OnDemandActivationCollector {
  newlyActivated: string[];
}

// ============================================================
// PiAgent Implementation
// ============================================================

/** Backend-executed session tools currently supported by PiAgent. */
export const PI_BACKEND_SESSION_TOOL_NAMES = new Set<string>([
  'call_llm',
  'spawn_session',
  'browser_tool',
  // POO-356 Plan A Step 3a: the use_tool dispatcher entry — executed host-side
  // by unwrapping { name, arguments } and re-routing into the inner tool's own
  // execution path (handleToolExecuteRequest). The canonical registry declares
  // it as a backend tool, so the parity guard requires the name here.
  USE_TOOL_TOOL_NAME,
  // POO-286: main-assistant host tools — desktop-executed via
  // executeAssistantHostTool (see executeSessionTool). The canonical registry
  // declares them as backend tools, so the parity guard requires these names
  // here whether or not the host executor is installed.
  'polo_image_generate',
  'polo_image_batch',
  'polo_publish_airdrop',
  // POO-498 (PA-CHAT): the project automations tools — executed host-side via
  // the shared handlers (handlers/project-automations.ts) with the
  // SessionManager-stamped facade on the tool context. The canonical registry
  // declares them as backend tools, so the parity guard requires these names.
  'automations_create',
  'automations_update',
  'automations_set_enabled',
  // POO-533 换脑底座: the delegate tool — executed host-side through the
  // coordinator the SessionManager stamps on the agent (BaseAgent.runDelegate).
  // The canonical registry declares it as a backend tool, so the parity guard
  // requires the name here. Fail-closed visibility: without the session
  // layer's allowDelegate flag the tool never registers.
  DELEGATE_TOOL_NAME,
]);

/**
 * POO-350 U3 — Pi-specific description supplements for session tools whose
 * usage guidance was moved OUT of the compact system prompt (## Browser Tools,
 * ## LLM Tool (`call_llm`), ## Session Self-Management, ## Source Templates).
 *
 * When the context-on-demand flow is active, the compact prompt no longer
 * carries those sections, so each tool's key operating points ride INSTEAD in
 * the tool definition itself (`buildSessionToolDefs` appends these to
 * `description`) — they enter `body.tools` the moment the model loads the tool
 * via `load_tools`, with no dependency on reading host-machine docs. The keys
 * are BARE tool names; values are appended verbatim.
 *
 * Shared contract, untouched: `SESSION_TOOL_DEFS` / `TOOL_DESCRIPTIONS` in
 * session-tools-core stay byte-for-byte identical — this map only patches the
 * Pi proxy copies, and ONLY while the on-demand flow is active. The
 * `<tool_catalog>` summaries are unaffected (they read the description's first
 * sentence, which these trailing supplements never change).
 *
 * Exported for the POO-345 acceptance replay harness only: it assembles the
 * ON-state proxy defs itself and must patch the same descriptions the host
 * does, or Gate #3 exercises a prompt the product never sends.
 */
export const ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS: Record<string, string> = {
  browser_tool: `Key operating points (the compact prompt carries no full Browser Tools section):
- Core loop: \`open\` → \`navigate <url>\` → \`snapshot\` → \`click\`/\`fill\`/\`select\` on the returned @e refs.
- Batch commands with semicolons in string mode (\`fill @e1 x; fill @e2 y; click @e3\`); a batch stops after navigation commands. Array mode preserves raw arguments exactly (recommended for semicolons, tabs, newlines).
- Prefer \`snapshot\` over \`screenshot\` for element interaction, and re-run \`snapshot\` after every navigation — refs change with the DOM.
- \`suggest <sub-step>\` asks a fast dual-model layer to locate a planned sub-step on the current snapshot; it is read-only — verify the suggested ref, then run the command yourself.
- Run \`browser_tool --help\` whenever you are unsure about syntax or which commands exist.
- Lifecycle when done: \`close\` destroys the window, \`release\` dismisses the agent overlay but leaves the page to the user, \`hide\` preserves state so \`open\` re-shows it instantly.`,
  // POO-534 阻塞 3 修正: the delegate pointer branches on the SAME
  // `delegateConfigured` gate as the system prompt's 换脑指引段 — a getter so
  // each tool-build read sees the CURRENT policy (admin sync lands before
  // the per-turn tool build). 未配置时写回 spawn_session 旧语义，不提
  // delegate（模型绝不能被指向一个不存在的工具）。
  get call_llm() {
    const delegateConfigured = TURN_RUNTIME_FLAGS.delegate && hasAnyTierConfigured(getAdminDelegatePolicy());
    return `Key operating points (the compact prompt carries no full LLM Tool section):
- It is a SINGLE completion: no tools, no multi-turn, and it never sees this conversation's history.
- Best for batch/parallel processing, structured extraction (\`outputSchema\` guarantees JSON output), large files via \`attachments\` (content is loaded for you, off your context), and deep reasoning on a self-contained subtask via \`model\`.
- If the subtask needs file/shell tools, ${delegateConfigured
    ? 'use the `delegate` tool instead; open a separate conversation (`spawn_session`) ONLY when the user explicitly asks for one'
    : 'delegate to a subagent (spawn_session) instead'}; if it needs this conversation's context, handle it yourself.`;
  },
  set_session_labels: `Key operating points (the compact prompt carries no full Session Self-Management section):
- Labels come in two shapes: boolean (presence-only) labels are a plain ID (e.g. "bug"); valued labels use the \`id::value\` form and are only valid when the label declares a \`valueType\` — \`number\` accepts decimals only (no scientific notation), \`date\` requires \`YYYY-MM-DD\` (or \`YYYY-MM-DDTHH:mm\`), \`string\` accepts anything.
- Setting labels triggers \`LabelAdd\`/\`LabelRemove\` automation events; a per-entry rejection names the offending entry (unknown base ID, value on a boolean label, or a value that does not match the declared \`valueType\`).`,
  list_sessions: `Key operating points (the compact prompt carries no full Session Self-Management section):
- Filter first, then detail: narrow with status/label/search instead of a high-limit full scan, and call \`get_session_info\` for the full picture of one session (list-then-detail).`,
  render_template: `Key operating points (the compact prompt carries no full Source Templates section):
- Workflow: fetch the data from the source → call \`render_template\` with the source slug, template ID and shaped data → output an \`html-preview\` block with the returned path as \`"src"\`.
- Available templates and their expected data shapes are documented in the source's \`guide.md\` "Templates" section.
- Soft validation: templates declare required fields — a missing field still renders, but the result carries warnings; fix and re-render if needed.`,
};

/**
 * Map a transport `err.code` to an agent-facing string for `browser_tool` failures.
 * Returns null for unknown codes so callers can fall back to the raw `err.message`.
 *
 * Receiver-side check: keyed on `err.code === 'X'`, never `instanceof CodedError` —
 * the transport reconstructs a plain `Error` with `.code` attached.
 */
function mapBrowserToolErrorCode(code: string): string | null {
  switch (code) {
    case 'BROWSER_NO_CAPABLE_CLIENT':
    case 'CAPABILITY_UNAVAILABLE':
      return 'No connected desktop client supports browser tools, or no client is currently connected. ' +
        'Ask the user to open this workspace from the Polo AI desktop app.';
    case 'CLIENT_DISCONNECTED':
      return 'The desktop client that owned this browser session disconnected. ' +
        'Ask the user to reconnect and retry.';
    case 'CLIENT_REQUEST_TIMEOUT':
      return 'Browser operation timed out (>30s). The desktop client may be unresponsive.';
    case 'BROWSER_INSTANCE_NOT_OWNED':
      return 'That browser instance ID doesn\'t belong to this session. ' +
        'Use `windows` to list owned instances, or `open` to create a new one.';
    case 'BROWSER_REMOTE_UPLOAD_NOT_SUPPORTED':
      return 'File upload from a remote agent is not supported. ' +
        'Ask the user to attach the file to the session.';
    case 'BROWSER_REMOTE_EVALUATE_BLOCKED':
      return 'JavaScript evaluation is disabled on this desktop client. ' +
        'Ask the user to enable it in settings.';
    default:
      return null;
  }
}

/**
 * Backend implementation using the Pi coding agent SDK via subprocess.
 *
 * Spawns a pi-agent-server subprocess and communicates via JSONL protocol.
 * Extends BaseAgent for common functionality (permission mode, source management,
 * planning heuristics, config watching, usage tracking).
 */
export class PiAgent extends BaseAgent {
  protected backendName = 'Polo AI Backend';

  // ============================================================
  // Subprocess State
  // ============================================================

  // Subprocess process handle
  private subprocess: ChildProcess | null = null;
  // POO-247 review: children that killSubprocess / killSubprocessGracefully
  // are killing ON PURPOSE. Registered BEFORE the SIGTERM is sent so the
  // child's (possibly delayed) exit event can distinguish an intentional
  // teardown from a genuine self-death — even after a stale child was
  // replaced by a fresh spawn and `this.subprocess` no longer refers to it.
  private intentionallyKilledChildren = new WeakSet<ChildProcess>();
  private readline: ReadlineInterface | null = null;
  private subprocessReady: Promise<void> | null = null;
  private subprocessReadyResolve: (() => void) | null = null;
  // POO-438 (review medium): the handshake must be failably bounded — this
  // reject settles a still-pending handshake on child exit, spawn error,
  // intentional teardown and the overall timeout below.
  private subprocessReadyReject: ((error: Error) => void) | null = null;
  // POO-438 (re-review must-fix 1): bumped by EVERY intentional teardown
  // (killSubprocess / killSubprocessGracefully). spawnSubprocess snapshots it
  // when the init handshake starts; if it differs when that handshake fails,
  // the runtime this send belonged to was torn down MID-HANDSHAKE and the
  // failure handler must only clean up (kill the child) and rethrow — never
  // cold-start a replacement on a runtime the session layer has discarded.
  private subprocessTeardownGeneration = 0;
  private invocationCredentialProxy: InvocationCredentialProxy | null = null;
  // POO-247: set when the subprocess died or errored ON ITS OWN (exit/error
  // events) — an intentionally-killed subprocess (destroy/killSubprocess)
  // never sets it. `isRuntimeHealthy` reports on this so the session layer
  // can rebuild the cached agent instead of failing the next turn locally.
  private unexpectedSubprocessExit: boolean = false;

  // Pi session ID (managed by subprocess, reported back)
  private piSessionId: string | null = null;

  // State
  private _isProcessing: boolean = false;
  private abortReason?: AbortReason;

  // Event adapter
  private adapter: PiEventAdapter;

  // Event queue for streaming (AsyncGenerator pattern over subprocess JSONL)
  private eventQueue = new EventQueue();

  // Error deduplication — suppress identical consecutive errors after a threshold
  // to prevent a broken subprocess from flooding the user's session.
  private lastSubprocessError: string | null = null;
  private subprocessErrorRepeatCount = 0;
  private static readonly MAX_IDENTICAL_SUBPROCESS_ERRORS = 3;

  /**
   * POO-438 (review medium): overall bound on the init handshake ('ready'
   * after 'init'). The pre-POO-438 code awaited a promise only the 'ready'
   * line could settle — a wedged child hung `spawnSubprocess` (and the whole
   * send) forever. Exit/error/teardown now reject the handshake promise
   * directly; this bound covers the one remaining shape: a child that never
   * answers at all. 25s: comfortably above a cold Bun start on a slow disk,
   * far below a user-noticeable hang. Mutable static so tests can observe the
   * timeout path quickly.
   */
  static SUBPROCESS_INIT_TIMEOUT_MS = 25_000;

  private resetSubprocessErrorDedup(): void {
    this.lastSubprocessError = null;
    this.subprocessErrorRepeatCount = 0;
  }

  // Ring buffer of recent subprocess stderr. Always on (independent of POLO_AI_DEBUG)
  // so that connection-test and other failures can surface what the subprocess
  // actually said, instead of a bare "timed out" with no context.
  private stderrBuffer: string[] = [];
  private stderrBufferBytes = 0;
  private static readonly STDERR_BUFFER_MAX_BYTES = 8 * 1024;

  private recordStderr(chunk: string): void {
    if (!chunk) return;
    // If a single chunk is larger than the cap, keep only its tail so the
    // buffer always holds the most-recent output even in pathological cases.
    const effective = chunk.length > PiAgent.STDERR_BUFFER_MAX_BYTES
      ? chunk.slice(chunk.length - PiAgent.STDERR_BUFFER_MAX_BYTES)
      : chunk;
    this.stderrBuffer.push(effective);
    this.stderrBufferBytes += effective.length;
    // Drop oldest chunks until we're back under the cap, but always keep at
    // least one entry so a single-chunk tail survives.
    while (this.stderrBufferBytes > PiAgent.STDERR_BUFFER_MAX_BYTES && this.stderrBuffer.length > 1) {
      const dropped = this.stderrBuffer.shift()!;
      this.stderrBufferBytes -= dropped.length;
    }
  }

  /** Returns the most recent subprocess stderr output (up to ~8KB). Empty string if nothing captured. */
  getRecentStderr(): string {
    return this.stderrBuffer.join('');
  }

  // Pending permission requests (used by handlePreToolUseRequest for ask-mode prompting)
  private pendingPermissions: Map<string, {
    resolve: (allowed: boolean) => void;
    toolName: string;
    /** POO-365: prompt type of THIS request — respondToPermission branches on it. */
    promptType?: string;
    /** POO-365: 'local_folder_access' only — the folder keys "Always Allow" remembers. */
    folderKeys?: string[];
    /** POO-425 (rule 14): the answer lands through the shared applyPermissionDecision. */
    command: string;
    baseCommand: string;
    grant?: PermissionGrantOptions;
    rememberKey?: Omit<RememberedGrant, 'createdAt'>;
  }> = new Map();

  // Pending tool executions (correlation map for subprocess tool_execute_request -> main process -> tool_execute_response)
  private pendingToolExecutions: Map<string, {
    resolve: (result: { content: string; isError: boolean }) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending mini completions (correlation map for subprocess mini_completion_result)
  private pendingMiniCompletions: Map<string, {
    resolve: (text: string | null) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending llm_query calls (correlation map for subprocess llm_query_result).
  // Separate from pendingMiniCompletions because the payload shape differs:
  // queryLlm returns a full LLMQueryResult, not just text.
  private pendingLlmQueries: Map<string, {
    resolve: (result: LLMQueryResult) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // POO-134: local cancellation handles for in-flight llm_query calls. The
  // verifier supplies an AbortSignal; firing it sends `llm_query_cancel` to the
  // subprocess (which aborts/disposes the ephemeral session) and settles the
  // pending promise here. Purely local — never serialized onto the wire request.
  private pendingLlmQueryCancellers: Map<string, () => void> = new Map();

  // POO-533 换脑底座: pending delegate runs (correlation map for the worker's
  // `delegate_result`) and the local cancellation handles used by the
  // coordinator. Mirrors pendingLlmQueries/pendingLlmQueryCancellers — a
  // subprocess crash rejects every in-flight brain (FR-14, no half states),
  // and agent abort cancels them all (FR-05 stop propagation).
  private pendingDelegates: Map<string, {
    resolve: (result: import('./delegate/contract.ts').DelegateResultMessage['result']) => void;
    reject: (error: Error) => void;
    /** 审查中项 20/14：本 run 的工具请求路由（协调器的 handleToolRequest）。 */
    onToolRequest?: (req: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ content: string; isError: boolean }>;
  }> = new Map();
  private pendingDelegateCancellers: Map<string, (reason: string) => void> = new Map();
  /** RPC counter for delegate RPC ids (shared with the llm_* counters' spirit). */
  private delegateRpcIdCounter = 0;

  // Pending ensure_session_ready requests (branch preflight handshake)
  private pendingEnsureSessionReady: Map<string, {
    resolve: (sessionId: string | null) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending compact requests (manual compaction RPC)
  private pendingCompactions: Map<string, {
    resolve: (result: { summary: string; firstKeptEntryId: string; tokensBefore: number } | null) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Pending runtime config updates (custom endpoint model capability refresh)
  private pendingRuntimeConfigUpdates: Map<string, {
    resolve: (updated: boolean) => void;
    reject: (error: Error) => void;
  }> = new Map();

  // Metadata captured before PreToolUse stripping, keyed by toolCallId.
  // This provides a deterministic bridge when side-channel metadata store misses.
  private preToolMetadataByCallId: Map<string, {
    intent?: string;
    displayName?: string;
    capturedAt: number;
  }> = new Map();

  // Current user message (for context in summarization)
  private currentUserMessage: string = '';

  // Pool reference for convenience (from this.config.mcpPool)
  private get mcpPool(): McpClientPool | undefined { return this.config.mcpPool; }

  // Cached session tool context (lazy-created on first session tool call)
  private _sessionToolContext: SessionToolContext | null = null;

  // Last allowRequestUserInput value sent to the subprocess — used to detect
  // capability drift between turns (desktop ↔ messaging switches).
  private _lastRegisteredAllowRequestUserInput: boolean = false;

  // Last allowRenderUi value sent to the subprocess — same drift detection
  // for the render_ui tool (Generative UI inline cards).
  private _lastRegisteredAllowRenderUi: boolean = false;

  // Last allowGenerateApp value sent to the subprocess — same drift detection
  // for the generate_app tool (Generative UI canvas apps).
  private _lastRegisteredAllowGenerateApp: boolean = false;

  // Last allowGoalUpdate value sent to the subprocess — same drift detection
  // for the goal_update tool (POO-134 goal turns only).
  private _lastRegisteredAllowGoalUpdate: boolean = false;

  // Last allowProjectContext value sent to the subprocess — same drift
  // detection for the project_context_* tools (POO-196 committed-project
  // turns only).
  private _lastRegisteredAllowProjectContext: boolean = false;

  // POO-503: last allowProjectAutomations value sent to the subprocess —
  // same drift detection for the automations_* tools (facade-stamped
  // sessions only). The flag is derived from the callback registry at
  // registration time, so it only drifts if the registration itself changed.
  private _lastRegisteredAllowProjectAutomations: boolean = false;

  // POO-486 P1-4: last PER-FAMILY connector flag values sent to the
  // subprocess — same drift detection, one tracker per family (a family
  // connecting/disconnecting mid-process re-registers exactly its tools).
  private _lastRegisteredAllowFeishuConnectorTools: boolean = false;
  private _lastRegisteredAllowDingtalkConnectorTools: boolean = false;
  private _lastRegisteredAllowWecomConnectorTools: boolean = false;

  // POO-358: last projectFilesWritable value sent to the subprocess — drift
  // detection for the two project WRITE tools (upload_project_files /
  // project_context_suggest). Default true matches the base agent.
  private _lastRegisteredProjectFilesWritable: boolean = true;

  // POO-450 (U6): last allowFileEditAt value sent to the subprocess — drift
  // detection for the file-editor tools (edit_file_at / open_file_in_sidebar).
  // Default false matches the base agent's fail-closed flag.
  private _lastRegisteredAllowFileEditAt: boolean = false;

  // POO-349 U2b: last includeLoadTools value sent to the subprocess — drift
  // detection for the load_tools entry. Flips when the contextOnDemand switch
  // toggles or the model moves between an interceptor-supported API and an
  // unsupported one (Google/Bedrock ↔ supported) while the subprocess lives.
  private _lastRegisteredIncludeLoadTools: boolean = false;

  // POO-356 review: last includeUseTool value sent to the subprocess — drift
  // detection for the use_tool dispatcher entry, tracked SEPARATELY from
  // includeLoadTools. The two gates are independent switches (load_tools rides
  // isOnDemandContextActive, use_tool rides isUseToolDispatcherActive), so
  // either one drifting alone must re-register. Initialized to the base
  // gate's fail-closed value (false) so a session constructed before any
  // dispatcher wiring is drift-free on its first sync — same convention as
  // _lastRegisteredIncludeLoadTools.
  private _lastRegisteredIncludeUseTool: boolean = false;

  // POO-533: last allowDelegate value sent to the subprocess — drift
  // detection for the delegate tool (a policy landing or a hidden/mini flip
  // mid-process must re-register the toolset).
  private _lastRegisteredAllowDelegate: boolean = false;

  // POO-614: the official sub-agent roster signature the subprocess's current
  // session-tool registration was built from ('' = delegate unarmed — the
  // same convention as the Claude cache key's ::sa- part). The delegate
  // description renders the live-read roster, so a mid-session roster change
  // drifts this key and the next sync re-registers with the new section;
  // an unchanged roster never re-registers.
  private _lastRegisteredSubAgentRosterKey: string = '';

  // POO-552 (U6): last allowChatFileSend value sent to the subprocess —
  // drift detection for send_chat_file (a messaging binding connecting or
  // dropping mid-process must re-register the toolset).
  private _lastRegisteredAllowChatFileSend: boolean = false;

  // POO-566 D4: last allowPlanModeRequest value sent to the subprocess —
  // drift detection for request_plan_mode (a desktop↔automation turn flip
  // mid-process must re-register the toolset).
  private _lastRegisteredAllowPlanModeRequest: boolean = false;

  // POO-667 C0: last allowPoloCapabilities value sent to the subprocess —
  // drift detection for the 13 capability tools (a desktop↔headless or
  // paired↔unpaired turn flip mid-process must re-register the toolset).
  private _lastRegisteredAllowPoloCapabilities: boolean = false;
  /**
   * POO-260 批 3 真机修复（P1-①）：memory_search 的注册面快照——此前缺席，
   * 漂移检测从不追踪该旗标：首轮构造时开关缓存尚未落地（登录竞态，读取
   * fail-closed）→ register_tools 永不带 memory_search（REPLACE 语义移除），
   * 且每轮 chat() 的引导段按**当轮事实**重建（缓存落地后转为提及）——
   * 引导段宣称可用而子进程工具集永不跟随＝MEM-12 真机红（工具注册可见但
   * 调度拒绝 "No matching loadable tool"）。漂移检测补上后，工具集在缓存
   * 落地的下一轮自动重注册（与引导段同源同拍）。
   */
  private _lastRegisteredAllowMemoryTools: boolean = false;

  // POO-356 Plan A Step 3a: bare session tools whose schema has been delivered
  // INLINE (load_tools deliveryMode 'inline-schema'), canonical
  // `mcp__session__<name>` names, order-preserving. Inline schemas live in
  // conversation messages that /compact removes — unlike header tools, whose
  // registration survives compaction — so the host records them here so a
  // later turn (Step 3b's dispatcher mode) can re-emit them after compaction.
  private _inlineSchemaDeliveredTools: string[] = [];

  // POO-357 Plan A Step 3b: canonical `mcp__session__<name>` names whose
  // inline schema is STILL PRESENT in the current context (delivered via a
  // load_tools result or a per-turn `<preloaded_tool_schemas>` block).
  // Compaction removes those messages, so this set resets on every completed
  // compaction (manual /compact RPC success or auto-compaction) while
  // `_inlineSchemaDeliveredTools` survives — the delta between the two sets is
  // exactly what the next dispatcher turn re-emits. Exact mirror of the
  // POO-355 spike's `emittedSinceCompact` set.
  private _inlineSchemaEmittedSinceCompact: string[] = [];

  // POO-349 U2b: session tools the model has LOADED this session (canonical
  // `mcp__session__<name>` names, order-preserving). Grows via load_tools,
  // mention preloading and CTX-05 self-healing; deliberately NOT reset by
  // auto-compaction or manual /compact — it survives compaction naturally,
  // and each turn intersects it with the CURRENT eligible set so revoked
  // capabilities drop out at send time.
  private _loadedSessionTools: string[] = [];

  // POO-350 U3: THIS turn's available skill snapshot (effective bundled +
  // canonical, as assembled by BaseAgent.chat). Set at the start of every
  // on-demand chat turn and cleared in `chatImpl`'s `finally` block so a
  // finished/aborted turn never retains a stale snapshot; `load_tools({ skills })`
  // resolves against STRICTLY this snapshot — slugs outside it are reported as
  // missing and no unavailable skill is ever leaked. Null while the flow is
  // inactive or between turns.
  private _currentTurnSkills: import('../skills/types.ts').LoadedSkill[] | null = null;

  // RPC request counter for unique IDs
  private rpcIdCounter: number = 0;

  // POO-502: steers handed to the subprocess and not yet acknowledged —
  // `steer id` → the exact text that was sent. An `accepted:true` ack retires
  // the entry; `accepted:false` (or the turn ending with the entry still
  // pending) reports it as `steer_undelivered` so the session layer re-queues.
  private pendingSteerAcks = new Map<string, string>();

  // POO-502: whether the LIVE subprocess advertised `steer_ack` in its ready
  // capabilities. Old subprocesses stay silent — their steers keep today's
  // "treated as handed off" behaviour and the turn-end fallback stays off.
  private subprocessSteerAckSupported: boolean = false;

  // POO-502 r3 (P1): set while a USER stop is tearing the turn down. Per the
  // repo contract "stopping means do not start new turns", undelivered steers
  // are then only CLEARED — no `steer_undelivered` report, no auto re-queue
  // (a report pushed into the just-emptied queue would be auto-sent as a new
  // turn). The session layer restores the texts to the input box instead.
  // Mirrors the Claude channel: its forceAbort/interruptForHandoff drop
  // pendingSteerMessage without reporting (claude-agent.ts). Redirect and
  // handoff reasons keep reporting. Cleared at the next turn start.
  private suppressSteerReports: boolean = false;

  // OAuth token refresh (ChatGPT Plus)
  /**
   * @deprecated Use onBackendAuthRequired (inherited from BaseAgent) instead.
   * Kept as a getter/setter alias for backward compatibility.
   */
  get onChatGptAuthRequired(): ((reason: string) => void) | null {
    return this.onBackendAuthRequired;
  }
  set onChatGptAuthRequired(cb: ((reason: string) => void) | null) {
    this.onBackendAuthRequired = cb;
  }
  private tokenRefreshInProgress: Promise<void> | null = null;

  // Global mutex: keyed by connectionSlug so multiple PiAgent instances
  // sharing the same connection don't race concurrent token refreshes.
  private static globalRefreshMutex: Map<string, Promise<void>> = new Map();

  // ============================================================
  // Constructor
  // ============================================================

  private readonly managedFileOnly: boolean;

  constructor(config: BackendConfig) {
    const resolvedModel = config.model || '';
    const modelDef = getModelById(resolvedModel);
    super(config, resolvedModel, modelDef?.contextWindow);
    this.managedFileOnly = config.toolExecutionPolicy === 'managed-file-only';

    this._supportsBranching = true;

    this.piSessionId = config.session?.sdkSessionId || null;
    this.adapter = new PiEventAdapter();
    if (modelDef?.contextWindow) {
      this.adapter.setContextWindow(modelDef.contextWindow);
    }
    if (config.miniModel) {
      this.adapter.setMiniModel(config.miniModel);
    }

    // Set session dir on adapter for concurrent-safe toolMetadataStore lookups
    // (POO-205 C5: the ACTUAL store directory — config.sessionDir when the
    // host sends one, else the legacy workspace-root layout).
    const adapterSessionDir = this.resolveSessionDir();
    if (adapterSessionDir) {
      this.adapter.setSessionDir(adapterSessionDir);
    }

    // POO-479 unit 4: the adapter's overflow-fallback wiring is gone — the
    // worker's turn runtime owns every turn and always releases the final
    // agent_end (the queue completes there).

    if (!config.isHeadless) {
      this.startConfigWatcher();
    }

    // POO-533 (B1): the delegate sub-activity seam — brain tool_start/tool_result
    // events enter THIS agent's event queue so processEvent persists them into
    // the session jsonl and forwards them to the renderer. NEVER sendEvent
    // directly (renderer-only, no persistence).
    this.emitDelegateSubactivity = (event) => {
      this.eventQueue.enqueue(event as never);
    };
  }

  /**
   * Guardrail: ensure every backend-mode session tool from core is implemented here.
   * This fails fast in development/CI instead of surfacing as runtime "Unknown session tool".
   */
  private assertBackendSessionToolParity(): void {
    const missing = [...SESSION_BACKEND_TOOL_NAMES].filter(
      (name) => !PI_BACKEND_SESSION_TOOL_NAMES.has(name),
    );

    if (missing.length > 0) {
      throw new Error(
        `PiAgent missing backend session tool implementations: ${missing.join(', ')}`,
      );
    }
  }

  // ============================================================
  // Subprocess Management
  // ============================================================

  /**
   * Ensure the subprocess is spawned and ready.
   * Lazy initialization -- spawns on first use.
   */
  private async ensureSubprocess(): Promise<void> {
    if (this.subprocess && this.subprocessReady) {
      await this.subprocessReady;
      return;
    }

    await this.spawnSubprocess();
  }

  /**
   * Spawn the pi-agent-server subprocess and set up JSONL communication.
   */
  private async spawnSubprocess(): Promise<void> {
    // POO-438 (re-review must-fix 1, hardened per the final note ①): snapshot
    // the teardown generation at METHOD ENTRY — before ANY await. Credential
    // resolution below (Copilot refresh / getPiAuth / invocation proxy) can
    // yield; a destroy() landing in that same tick previously snapshot AFTER
    // the teardown and the guard saw "unchanged", cold-starting a fallback on
    // the disposed runtime and leaving the prewarmed child orphaned. From
    // THIS line on, a teardown (destroy / disposeForRestart / reconnect /
    // clearHistory …) changes the generation, so a handshake failure below is
    // recognised as teardown-caused instead of triggering a cold restart.
    const teardownGenerationAtHandshakeStart = this.subprocessTeardownGeneration;
    const runtime = getBackendRuntime(this.config);
    const piServerPath = runtime.paths?.piServer;
    if (!piServerPath) {
      throw new Error('piServerPath not configured. Cannot spawn Pi subprocess.');
    }

    const nodePath = runtime.paths?.node || process.execPath;
    const cwd = this.resolvedCwd();

    this.debug(`Spawning Pi subprocess: ${nodePath} ${piServerPath}`);
    this.resetSubprocessErrorDedup();
    // POO-247: a fresh spawn is a healthy runtime — clear any earlier death mark.
    this.unexpectedSubprocessExit = false;

    // Build session ID and session dir path upfront (used for spawn env + init command)
    // POO-205 C5: the spawn env, private pi-home and the init sessionPath all
    // use the session's ACTUAL store directory (config.sessionDir for project
    // sessions), falling back to the legacy workspace-root layout.
    const sessionId = this.config.session?.id || `agent-${Date.now()}`;
    const sessionDir = this.config.session
      ? this.resolveSessionDir()
      : undefined;

    // Build spawn args — optionally preload the network interceptor
    // for tool metadata injection/capture across all API formats.
    const args = [piServerPath];
    const interceptorPath = runtime.paths?.interceptor;
    if (interceptorPath) {
      args.unshift('--require', interceptorPath);
    }

    // Resolve credentials before spawning so we can derive AWS env vars
    // from the same fetch that produces piAuth (single source of truth).

    // For Copilot OAuth: preemptively refresh the short-lived Copilot token
    // before fetching credentials, so getPiAuth() picks up a fresh token.
    // refreshAndPushTokens guards this.subprocess internally — safe to call pre-spawn.
    if (this.config.authType === 'oauth' && runtime.piAuthProvider === 'github-copilot') {
      const slug = this.config.connectionSlug || 'pi';
      const stored = await getCredentialManager().getLlmOAuth(slug);
      if (stored?.refreshToken && (!stored.expiresAt || stored.expiresAt < Date.now() + 5 * 60_000)) {
        this.debug('Copilot token expired or expiring soon — refreshing before session start');
        await this.refreshAndPushTokens();
      }
    }

    // Retrieve auth credentials for the subprocess.
    // Custom endpoint mode must NOT fall back to global API keys — keyless local endpoints
    // are valid, and non-local endpoints should fail explicitly instead of using unrelated creds.
    const piAuth = await this.getPiAuth();
    const isCustomEndpointMode = !!runtime.customEndpoint;
    const legacyApiKey = (!piAuth && !isCustomEndpointMode) ? await this.getApiKey() : undefined;
    if (isCustomEndpointMode && !piAuth) {
      this.debug('Custom endpoint mode: no provider credential configured, sending empty API key');
    }

    const invocationScoped = this.sessionStorage.owner === 'cli';
    const proxyAuth = await this.configureInvocationCredentialProxy(piAuth, legacyApiKey, runtime);

    // IAM material is never placed in a CLI model subprocess. Desktop keeps
    // the existing provider-native environment behavior.
    const awsEnv = invocationScoped ? {} : this.buildAwsEnv(piAuth, runtime);
    const debugEnv =
      (process.argv.includes('--debug') || process.env.POLO_AI_DEBUG === '1') ? '1' : '0';
    const childEnv = buildPiSubprocessEnvironment({
      invocationScoped,
      privateHome: invocationScoped
        ? join(sessionDir || this.config.workspace.rootPath, 'meta', 'pi-home')
        : undefined,
      envOverrides: this.config.envOverrides,
      awsEnv,
      sessionDir,
      debug: debugEnv === '1',
      stripCredentialEnv: isCustomEndpointMode || !!this.config.managedBilling,
    });

    // Spawn the subprocess — or adopt the POO-438 warm child when this spawn
    // is EXPLICITLY authorized to. Adoption is gated by an explicit config
    // marker (mayAdoptWarmPiSubprocess — set only by the interactive
    // managed-desktop session construction; never inferred from shapes like
    // managedBilling, per the POO-438 review) plus the spawn shape: never
    // CLI-scoped, never a USER custom endpoint, never Bedrock (AWS env).
    // POO-438 final arbitration: the PRODUCTION managed connection IS a
    // custom-endpoint wire shape (the admin gateway, openai-completions) —
    // with managedBilling present it adopts like any other managed session.
    // Nothing leaks: the prewarmed child's env carries no credentials
    // (stripCredentialEnv), and the endpoint and key reach the child only in
    // the `init` message below. The prewarmed child's fingerprint (profile +
    // cwd + nodePath/args/env minus POLO_AI_SESSION_DIR) must match — cwd
    // guards Bun's startup-time .env/bunfig.toml loading. Anything else — or
    // nothing prewarmed — takes the exact pre-existing spawn path below: zero
    // regression. The adopted child receives the SAME `init` message as a
    // fresh one (its session dir was a placeholder and is re-bound by the
    // init handshake), so nothing downstream can tell the difference.
    let warmAdoptionRefusal: AgentWarmAdoptedReason | null;
    if (!this.config.mayAdoptWarmPiSubprocess || invocationScoped) {
      warmAdoptionRefusal = 'unauthorized';
    } else if (isCustomEndpointMode && !this.config.managedBilling) {
      // A user's own endpoint never adopts (the managed gateway endpoint,
      // authorized via managedBilling, does — see above).
      warmAdoptionRefusal = 'custom_endpoint';
    } else if (runtime.piAuthProvider === 'amazon-bedrock') {
      warmAdoptionRefusal = 'bedrock';
    } else {
      warmAdoptionRefusal = null;
    }
    const warmProfile = warmAdoptionRefusal === null
      ? WARM_PI_PROFILE_MANAGED_DESKTOP
      : null;
    // Set up ready promise BEFORE spawning — a child that dies within the
    // spawn window must find the reject handle already in place (the
    // pre-POO-438 ordering, kept). The teardown-generation snapshot this
    // failure handler compares against was taken at method entry (above the
    // credential awaits).
    const ready = this.beginSubprocessReady();
    const warmChild = warmProfile
      ? acquirePiSubprocess({ nodePath, args, env: childEnv, cwd, profile: warmProfile })
      : null;
    if (warmProfile && !warmChild) {
      // An authorized, eligible spawn found no child to adopt. An EMPTY slot
      // and a slot held by another shape are different diagnoses — say which.
      warmAdoptionRefusal = hasMismatchedWarmPiSubprocess({ nodePath, args, env: childEnv, cwd, profile: warmProfile })
        ? 'fingerprint_mismatch'
        : 'no_warm_child';
    }
    let child: ChildProcess = warmChild ?? spawn(nodePath, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });

    this.subprocess = child;

    // POO-205 C5: init carries the session's ACTUAL store directory — the
    // subprocess builds .pi-sessions/.pi-agent/plans inside it. The wire
    // field name stays `sessionPath` (its consumers only ever meaning
    // "this session's directory"); an absent sessionDir falls back to the
    // legacy workspace-root layout.
    const sessionPath = this.config.session
      ? (this.resolveSessionDir() ?? '')
      : '';
    const plansFolderPath = sessionPath
      ? join(sessionPath, 'plans')
      : this.sessionStorage.getPlansPath(this.config.workspace.rootPath, sessionId);
    const workingDirectory = this.config.session?.workingDirectory || cwd;

    // Init command (flat structure matching subprocess InboundMessage type)
    const initMessage = {
      type: 'init',
      apiKey: proxyAuth.apiKey,
      model: this._model,
      cwd,
      thinkingLevel: this._thinkingLevel,
      workspaceRootPath: this.config.workspace.rootPath,
      sessionId,
      sessionPath,
      workingDirectory,
      plansFolderPath,
      miniModel: this.config.miniModel,
      providerType: this.config.providerType,
      authType: this.config.authType,
      workspaceId: this.config.workspace.id,
      piAuth: proxyAuth.piAuth,
      credentialProxy: proxyAuth.credentialProxy,
      managedSearch: proxyAuth.managedSearch,
      credentialIsolation: this.sessionStorage.owner === 'cli',
      toolExecutionPolicy: this.managedFileOnly ? 'managed-file-only' : undefined,
      baseUrl: runtime.baseUrl,
      customEndpoint: runtime.customEndpoint,
      customModels: runtime.customModels,
      // Branch params for Pi SDK session fork
      branchFromSdkSessionId: this.config.session?.branchFromSdkSessionId,
      branchFromSessionPath: this.config.session?.branchFromSessionPath,
      branchFromSdkTurnId: this.config.session?.branchFromSdkTurnId,
      // POO-568: the operational compaction-automation switch (admin-synced,
      // 运营不配即关) — the worker's INITIAL seed. The same switch rides every
      // prompt message below (review P1-3), so the worker judges each request
      // with the main process' live value instead of this session-creation
      // snapshot. The worker consumes it together with the engineering
      // master switch TURN_RUNTIME_FLAGS.compactionAutomation — both must be
      // on before the envelope / microcompact behaviours differ from today.
      compactionAutomation: getAdminCompactionAutomation(),
    };

    // Wire a child, send init and await the (finitely bounded) handshake.
    const startAttempt = async (candidate: ChildProcess, readyPromise: Promise<void>): Promise<void> => {
      this.attachSubprocessListeners(candidate);
      this.send(initMessage);
      await this.awaitSubprocessHandshake(readyPromise);
    };

    try {
      await startAttempt(child, ready);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (this.subprocessTeardownGeneration !== teardownGenerationAtHandshakeStart) {
        // POO-438 (re-review must-fix 1): the agent was torn down WHILE this
        // handshake was in flight (destroy / disposeForRestart / reconnect …)
        // — the teardown itself rejected the handshake and killed the child.
        // Mirror the cold path: kill (idempotent), spawn NO replacement and
        // surface the error. A model turn must never run, and no orphan child
        // may be spawned, on a runtime the session layer has discarded.
        this.killFailedHandshakeChild(child);
        throw error;
      }
      if (!warmChild) {
        // Cold spawn failed the handshake (exit/error/timeout): the child
        // cannot serve this session. Never leave it lingering, then surface
        // the error (pre-existing cold-path behavior).
        this.killFailedHandshakeChild(child);
        throw error;
      }
      // POO-438 (review medium): the ADOPTED warm child failed its handshake —
      // it exited, errored or went silent past the bound below. Kill it and
      // cold-start ONCE: the user sees a normal, marginally slower session
      // start instead of a forever-hanging send.
      this.debug(`Warm subprocess handshake failed (${reason}); killing it and cold-starting`);
      this.killFailedHandshakeChild(child);
      const fallbackReady = this.beginSubprocessReady();
      child = spawn(nodePath, args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
      });
      this.subprocess = child;
      this.resetSubprocessErrorDedup();
      // A fresh spawn is a healthy runtime — clear any death mark the failed
      // handshake left (same semantics as the top of this method).
      this.unexpectedSubprocessExit = false;
      try {
        await startAttempt(child, fallbackReady);
      } catch (fallbackError) {
        // POO-438 (re-review must-fix 2): the FALLBACK child failed its OWN
        // handshake (exit/error/timeout). It can never serve this session —
        // kill it exactly like the cold path does, so no wedged child lingers
        // as `this.subprocess` (its readline still feeding handleLine) under
        // a caller that is about to see this error.
        this.killFailedHandshakeChild(child);
        throw fallbackError;
      }
    }

    // POO-438 acceptance mark, written ONCE per spawn with the FINAL outcome:
    // did this send's agent actually START on the prewarmed child (true) or
    // on a fresh spawn (claim refused / fallback cold start)? A refusal or
    // fallback carries its fixed `reason` token (final arbitration — the
    // enum above); a true adoption carries no reason field at all.
    const warmAdopted = warmChild !== null && this.subprocess === warmChild;
    const warmAdoptedReason: AgentWarmAdoptedReason | null = warmAdopted
      ? null
      : warmProfile === null
        // Spawn-shape refusal at the gate above.
        ? (warmAdoptionRefusal ?? 'unauthorized')
        : warmChild === null
          // Pool had nothing to hand over.
          ? (warmAdoptionRefusal ?? 'no_warm_child')
          // An acquired child that failed its handshake — the fallback below
          // cold-started instead.
          : 'handshake_failed';
    writeDiagEvent({
      event: 'agent_warm_adopted',
      adopted: warmAdopted,
      ...(warmAdoptedReason ? { reason: warmAdoptedReason } : {}),
    });
    this.debug('Pi subprocess is ready');

    // POO-479 unit 2: the forced `requestSetAutoCompaction(true)` that used to
    // run here is GONE. Engine auto-compaction is pinned OFF on the worker's
    // settings manager (retry-policy.ts) — the engine never compacts or
    // auto-continues on its own, and Polo's turn runtime decides when to
    // compact (POO-479 unit 3). "Whether to tidy up" is no longer a setting
    // the main process pushes into the engine.

    // Register session-scoped tools as proxy tools in the subprocess.
    // These tools (SubmitPlan, config_validate, source auth, call_llm, etc.)
    // are executed in the main process when the LLM calls them.
    this.assertBackendSessionToolParity();
    this.sendSessionToolRegistration();

    // Register the pool's (possibly empty) source-tool set with the
    // subprocess — replace semantics mean the full set, even when empty.
    this.registerPoolToolsWithSubprocess();
  }

  /**
   * POO-438 (review medium): create the handshake promise. The reject handle
   * is retained so exit/error/teardown/timeout can settle a STILL-PENDING
   * handshake; the promise gets an early no-op catch so a rejection nobody
   * is awaiting (e.g. an exit between two spawn attempts) never becomes an
   * unhandled rejection. Returns the promise for the bounded await.
   */
  private beginSubprocessReady(): Promise<void> {
    let resolveFn!: () => void;
    let rejectFn!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    promise.catch(() => {});
    this.subprocessReady = promise;
    this.subprocessReadyResolve = resolveFn;
    this.subprocessReadyReject = rejectFn;
    return promise;
  }

  /**
   * POO-438 (review medium): await a handshake promise under the overall
   * bound. On timeout the pending handshake is rejected (and the wedged
   * child killed by the caller) — `spawnSubprocess` can never hang forever.
   */
  private async awaitSubprocessHandshake(ready: Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | null = setTimeout(() => {
      timer = null;
      this.dropPendingSubprocessReady(`Pi subprocess init handshake timed out after ${PiAgent.SUBPROCESS_INIT_TIMEOUT_MS}ms`);
    }, PiAgent.SUBPROCESS_INIT_TIMEOUT_MS);
    timer.unref?.();
    try {
      await ready;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * POO-438 (review medium): settle a still-pending handshake with an error
   * and drop the ready state. Resolved (successful) handshakes keep the
   * promise in `subprocessReady` — `ensureSubprocess` relies on it being
   * present.
   */
  private dropPendingSubprocessReady(reason: string): void {
    const reject = this.subprocessReadyReject;
    this.subprocessReady = null;
    this.subprocessReadyResolve = null;
    this.subprocessReadyReject = null;
    reject?.(new Error(reason));
  }

  /**
   * POO-438: a child whose handshake failed can never serve the session —
   * make sure it cannot linger (exit-path children are already gone; a
   * timeout child is wedged and gets SIGKILL). Marked as an intentional kill
   * so its (delayed) exit never marks the runtime unhealthy.
   */
  private killFailedHandshakeChild(child: ChildProcess): void {
    // POO-438 (re-review, adopted suggestion d): CLOSE the killed child's
    // readline, not just drop the reference — same as killSubprocess below —
    // so buffered stdout lines of the dying child can never leak into
    // handleLine afterwards.
    this.readline?.close();
    this.readline = null;
    this.dropPendingSubprocessReady('Pi subprocess init handshake failed');
    this.intentionallyKilledChildren.add(child);
    if (this.subprocess === child) this.subprocess = null;
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }

  /**
   * Attach the JSONL/stderr/exit/error wiring for a freshly created (or
   * adopted) child. Extracted verbatim from spawnSubprocess so the POO-438
   * cold-start fallback wires the replacement child identically.
   */
  private attachSubprocessListeners(child: ChildProcess): void {
    // Set up readline for JSONL parsing from stdout
    this.readline = createInterface({
      input: child.stdout!,
      crlfDelay: Infinity,
    });

    this.readline.on('line', (line: string) => {
      this.handleLine(line);
    });

    // Always capture stderr into a bounded ring buffer so callers (e.g. the
    // connection-test timeout path in factory.ts) can surface it on failure.
    // Keep the POLO_AI_DEBUG-gated log for interactive dev work.
    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      this.recordStderr(text);
      const trimmed = text.trim();
      if (trimmed) {
        this.debug(`[subprocess stderr] ${trimmed}`);
      }
    });

    // Handle subprocess exit
    child.on('exit', (code, signal) => {
      this.handleSubprocessExit(child, code, signal);
    });

    child.on('error', (error) => {
      this.debug(`Subprocess error: ${error.message}`);
      this.resetSubprocessErrorDedup();
      // POO-247: a spawn/runtime failure is a LOCAL lifecycle failure — classify
      // it honestly (session_worker_exited) instead of a bare error string.
      this.unexpectedSubprocessExit = true;
      // POO-438 (review medium): a spawn error must settle a pending
      // handshake — the pre-POO-438 code left it pending forever.
      this.dropPendingSubprocessReady(`Pi subprocess error before init completed: ${error.message}`);
      this.eventQueue.enqueue({
        type: 'typed_error',
        error: sessionWorkerExitedError(`Pi subprocess error: ${error.message}`),
      });
      // POO-502 r3: same authority rule as handleSubprocessExit — the worker
      // can no longer ack, so the main-process registry reports (or silently
      // clears on a user stop) before the queue closes.
      this.flushPendingSteerAcksAsUndelivered();
      this.eventQueue.complete();
    });
  }

  /**
   * Send pool's proxy tool defs to subprocess for model visibility.
   *
   * POO-639 D1: sent UNCONDITIONALLY — even an EMPTY pool set goes out so
   * the subprocess's replace-semantics registry actually removes source
   * tools when the last one disappears (disconnect / expiry / user disabled
   * a source). Sends that happen before the subprocess exists are dropped
   * harmlessly (stdin not writable); the ready path re-registers the full
   * set afterwards (registerPoolToolsWithSubprocess runs again on ready).
   */
  private registerPoolToolsWithSubprocess(): void {
    if (this.managedFileOnly || !this.mcpPool) return;
    const proxyDefs = this.mcpPool.getProxyToolDefs();
    this.send({
      type: 'register_tools',
      tools: proxyDefs,
      scope: 'pool',
    });
    this.debug(`Registered ${proxyDefs.length} MCP source tools from pool with subprocess`);
  }

  /**
   * Build the session-scoped proxy tool defs for the subprocess.
   *
   * Visibility mirrors the Claude adapter:
   * - `request_user_input` / `render_ui` only register when their capability
   *   flags are set (desktop interactive main-session turns; render_ui also
   *   requires the generativeUI.inline toggle).
   * - `browser_tool` is hidden when the built-in browser tool is disabled.
   * - the three POO-286 main-assistant host tools register only when the
   *   desktop executor is installed (process-level static; plan D1/D16).
   */
  private buildSessionToolDefs(officialSubAgents?: readonly SubAgentDefinition[]): SessionToolProxyDef[] {
    if (this.managedFileOnly) return [];
    let sessionToolDefs = getSessionToolProxyDefs({
      allowRequestUserInput: this.allowRequestUserInput,
      allowRenderUi: this.allowRenderUi,
      allowGenerateApp: this.allowGenerateApp,
      allowGoalUpdate: this.allowGoalUpdate,
      allowProjectContext: this.allowProjectContext,
      // POO-486 P1-4: the connector tools ride the per-turn PER-FAMILY
      // connected verdicts — each participates in the drift detection below.
      allowFeishuConnectorTools: this.allowFeishuConnectorTools,
      allowDingtalkConnectorTools: this.allowDingtalkConnectorTools,
      allowWecomConnectorTools: this.allowWecomConnectorTools,
      // POO-358: the two project WRITE tools ride their own per-turn gate
      // (the shared capability probe; probe failure answers true).
      projectFilesWritable: this.projectFilesWritable,
      // POO-450 (U6): the file-editor tools ride the per-turn armed flag —
      // participates in the drift detection below (a turn with the user's
      // named-file authorization must re-register the toolset).
      allowFileEditAt: this.allowFileEditAt,
      // POO-286: process-level static — deliberately NOT a per-turn flag, so
      // it stays out of syncSessionToolRegistration's drift detection.
      allowHostTools: assistantHostToolsAvailable(),
      // POO-349 U2b: the load_tools entry rides only on turns where the
      // context-on-demand flow is active for the current model. Participates
      // in drift detection below (switch toggle / model change re-registers).
      includeLoadTools: this.isOnDemandContextActive(),
      // POO-356 review: the use_tool dispatcher entry rides its OWN fail-closed
      // gate ({@link isUseToolDispatcherActive}) — NOT the on-demand flow
      // state. A native on-demand session (e.g. DeepSeek with the flow active
      // but no dispatcher mode wired, the Step 3a default) must never register
      // use_tool: the base implementation returns false until Step 3b wires
      // the 'dispatcher' delivery mode, so the entry stays unregistered and
      // every dispatch path fails closed.
      includeUseTool: this.isUseToolDispatcherActive(),
      // POO-503: the automations_* tools ride the delegation-facade fact —
      // a session the host stamped a facade on keeps them; an automation-run
      // conversation (and anything spawned from it) never gets one, so its
      // toolset omits the tools instead of advertising visible-but-refusing
      // ones. Session id read like getSessionToolContext().
      allowProjectAutomations: sessionAllowsProjectAutomations(this.config.session?.id || ''),
      // POO-533: the delegate tool rides its own per-turn gate (the session
      // layer arms it when ≥1 tier is configured and the session is neither
      // hidden nor mini). Participates in the drift detection below.
      allowDelegate: this.allowDelegate,
      // POO-552 (U6/D2): send_chat_file rides its own per-turn gate (the
      // session layer arms it when the workspace runs a message channel and
      // this session has a connected media-capable binding). Participates
      // in the drift detection below.
      allowChatFileSend: this.allowChatFileSend,
      // POO-566 D4: request_plan_mode rides its own per-turn gate (the
      // session layer arms it for desktop attended turns on a plan-capable
      // backend). Participates in the drift detection below.
      allowPlanModeRequest: this.allowPlanModeRequest,
      // POO-667 C0: the 13 capability tools ride their own per-turn gate
      // (the session layer arms it from the eligibility matrix — desktop
      // main-session turns bound to the current space, or PAIRED headless
      // turns). Participates in the drift detection below.
      allowPoloCapabilities: this.allowPoloCapabilities,
      // POO-260 U-C6: memory_search rides the personal-memory channel fact —
      // the session layer stamps it per registration; no channel → the tool
      // is absent (not visible-but-refusing).
      allowMemoryTools: sessionMemoryChannelActive(this.config.session?.id || ''),
    });

    // Mirror Claude's gate: hide `browser_tool` when the user has disabled
    // the built-in browser tool. Without this filter, Pi would still advertise
    // `mcp__session__browser_tool` while Claude doesn't — sessions would behave
    // inconsistently depending on backend.
    if (!getBrowserToolEnabled()) {
      sessionToolDefs = sessionToolDefs.filter(d => d.name !== 'mcp__session__browser_tool');
    }

    // POO-350 U3: while the context-on-demand flow is active, the compact
    // system prompt drops the verbose usage sections for these tools — the
    // key operating points ride in the Pi tool descriptions instead (see
    // ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS). Only the Pi proxy copies are
    // patched, ONLY on this path: with the flow inactive (or on Claude) every
    // description stays byte-for-byte the shared SESSION_TOOL_DEFS text.
    // The flip is covered by the includeLoadTools registration drift.
    if (this.isOnDemandContextActive()) {
      for (const def of sessionToolDefs) {
        const supplement = ON_DEMAND_PI_TOOL_DESCRIPTION_SUPPLEMENTS[def.name.slice(SESSION_TOOL_NAME_PREFIX.length)];
        if (supplement) def.description = `${def.description}\n\n${supplement}`;
      }
    }

    // Patch call_llm description with provider-specific model hint.
    // POO-533 (M10): the patch writes the miniModel NAME into the tool
    // description — with a delegate policy deployed, the tier default is no
    // longer that model, so the name patch is conditionalized away and a
    // tier-default note takes its place. With BOTH tiers unconfigured
    // (or the delegate flag off) the description stays byte-for-byte as
    // before this card.
    if (this.config.miniModel) {
      const callLlmDef = sessionToolDefs.find(d => d.name === 'mcp__session__call_llm');
      if (callLlmDef) {
        if (this.allowDelegate) {
          callLlmDef.description += `\n\nOmit the model parameter to use the configured tier default. Name a model only with 'reason' when the tier default cannot do the job.`;
        } else {
          callLlmDef.description += `\n\nDefault fast model for this session: ${this.config.miniModel}. Omit the model parameter to use it automatically.`;
        }
      }
    }

    // POO-614: the delegate description carries the effective official
    // sub-agent roster — the SAME buildDelegateToolDescription call the
    // Claude assembly point makes, on the SAME base text (the canonical
    // SESSION_TOOL_REGISTRY description; nothing above rewrites the delegate
    // entry). Live read → a roster change lands in the next registration
    // (the roster-key drift below re-registers); unarmed turns keep the
    // proxy copy byte-identical to the shared registry text.
    if (this.allowDelegate) {
      const delegateDef = sessionToolDefs.find(d => d.name === `mcp__session__${DELEGATE_TOOL_NAME}`);
      if (delegateDef) {
        // POO-614 review: a caller-supplied roster (sendSessionToolRegistration's
        // single read) wins; every other call site omits the argument and keeps
        // the live read — same shape as getSessionScopedTools' officialSubAgents
        // option on the Claude side.
        delegateDef.description = buildDelegateToolDescription(
          delegateDef.description,
          officialSubAgents ?? listEffectiveOfficialSubAgents(),
        );
      }
    }

    return sessionToolDefs;
  }

  /**
   * POO-614: the official sub-agent roster signature the CURRENT toolset is
   * built from ('' = delegate unarmed — no roster in play). With no argument
   * this live-reads the roster (drift comparison); sendSessionToolRegistration
   * passes the SAME array it just baked into the delegate description, so a
   * registration and its drift snapshot can never straddle a roster rewrite.
   */
  private currentSubAgentRosterKey(officialSubAgents?: readonly SubAgentDefinition[]): string {
    if (!this.allowDelegate) return '';
    return officialSubAgentsSignature(officialSubAgents ?? listEffectiveOfficialSubAgents());
  }

  /**
   * Send the current session tool registration to the subprocess.
   *
   * Uses scope 'session' — the subprocess REPLACES its session-tool set with
   * this exact list, so a tool omitted here (request_user_input on
   * non-desktop turns) is removed instead of lingering from a previous
   * desktop registration.
   */
  private sendSessionToolRegistration(): void {
    // POO-614 review: ONE roster read feeds both the registration below (the
    // delegate description) and its drift snapshot — the same array, so the
    // snapshot can never record a roster other than the one sent (previously
    // two live reads that only stayed consistent because this method is fully
    // synchronous). Unarmed sessions skip the read entirely (no statSync).
    const officialSubAgents = this.allowDelegate ? listEffectiveOfficialSubAgents() : [];
    const sessionToolDefs = this.buildSessionToolDefs(officialSubAgents);
    this.send({
      type: 'register_tools',
      tools: sessionToolDefs,
      scope: 'session',
    });
    this._lastRegisteredAllowRequestUserInput = this.allowRequestUserInput;
    this._lastRegisteredAllowRenderUi = this.allowRenderUi;
    this._lastRegisteredAllowGenerateApp = this.allowGenerateApp;
    this._lastRegisteredAllowGoalUpdate = this.allowGoalUpdate;
    this._lastRegisteredAllowProjectContext = this.allowProjectContext;
    this._lastRegisteredAllowProjectAutomations = sessionAllowsProjectAutomations(this.config.session?.id || '');
    this._lastRegisteredAllowFeishuConnectorTools = this.allowFeishuConnectorTools;
    this._lastRegisteredAllowDingtalkConnectorTools = this.allowDingtalkConnectorTools;
    this._lastRegisteredAllowWecomConnectorTools = this.allowWecomConnectorTools;
    this._lastRegisteredProjectFilesWritable = this.projectFilesWritable;
    this._lastRegisteredAllowFileEditAt = this.allowFileEditAt;
    this._lastRegisteredIncludeLoadTools = this.isOnDemandContextActive();
    this._lastRegisteredIncludeUseTool = this.isUseToolDispatcherActive();
    this._lastRegisteredAllowDelegate = this.allowDelegate;
    // POO-614: snapshot the roster signature the registration above baked
    // into the delegate description — computed from the SAME array, no
    // second read.
    this._lastRegisteredSubAgentRosterKey = this.currentSubAgentRosterKey(officialSubAgents);
    this._lastRegisteredAllowChatFileSend = this.allowChatFileSend;
    this._lastRegisteredAllowPlanModeRequest = this.allowPlanModeRequest;
    this._lastRegisteredAllowPoloCapabilities = this.allowPoloCapabilities;
    this._lastRegisteredAllowMemoryTools = sessionMemoryChannelActive(this.config.session?.id || '');
    this.debug(`Registered ${sessionToolDefs.length} session tools with subprocess (allowRequestUserInput=${this.allowRequestUserInput}, allowRenderUi=${this.allowRenderUi}, allowGenerateApp=${this.allowGenerateApp}, allowGoalUpdate=${this.allowGoalUpdate}, allowProjectContext=${this.allowProjectContext}, allowProjectAutomations=${this._lastRegisteredAllowProjectAutomations}, allowFileEditAt=${this.allowFileEditAt}, includeLoadTools=${this._lastRegisteredIncludeLoadTools}, includeUseTool=${this._lastRegisteredIncludeUseTool}, allowDelegate=${this.allowDelegate}, allowChatFileSend=${this.allowChatFileSend}, allowPlanModeRequest=${this.allowPlanModeRequest}, allowPoloCapabilities=${this.allowPoloCapabilities})`);
  }

  /**
   * Re-register proxy tools only when a capability flag drifted from what the
   * subprocess currently knows. The subprocess sets toolsChanged and recreates
   * its session on the next prompt.
   */
  private syncSessionToolRegistration(): void {
    const ruiDrifted = this._lastRegisteredAllowRequestUserInput !== this.allowRequestUserInput;
    const guiDrifted = this._lastRegisteredAllowRenderUi !== this.allowRenderUi;
    const gapDrifted = this._lastRegisteredAllowGenerateApp !== this.allowGenerateApp;
    const goalDrifted = this._lastRegisteredAllowGoalUpdate !== this.allowGoalUpdate;
    const pctxDrifted = this._lastRegisteredAllowProjectContext !== this.allowProjectContext;
    // POO-503: the automations_* flag re-reads the registry — a drift means
    // the facade registration changed underneath the live subprocess, so the
    // toolset must follow.
    const paDrifted = this._lastRegisteredAllowProjectAutomations !== sessionAllowsProjectAutomations(this.config.session?.id || '');
    // POO-486 P1-4: EACH family's flag drifts independently when that
    // family connects/disconnects for the session's space — either direction
    // re-registers the toolset.
    const cntFeishuDrifted = this._lastRegisteredAllowFeishuConnectorTools !== this.allowFeishuConnectorTools;
    const cntDingtalkDrifted = this._lastRegisteredAllowDingtalkConnectorTools !== this.allowDingtalkConnectorTools;
    const cntWecomDrifted = this._lastRegisteredAllowWecomConnectorTools !== this.allowWecomConnectorTools;
    const cntDrifted = cntFeishuDrifted || cntDingtalkDrifted || cntWecomDrifted;
    const pfwDrifted = this._lastRegisteredProjectFilesWritable !== this.projectFilesWritable;
    // POO-450 (U6): the file-editor tools' armed flag drifts between an
    // armed turn (named-file authorization carried / allow-all) and a bare
    // turn — either direction must re-register so the toolset follows.
    const fileEditDrifted = this._lastRegisteredAllowFileEditAt !== this.allowFileEditAt;
    // POO-349 U2b: the load_tools entry flips with the contextOnDemand switch
    // or with the current model's interceptor support (Google/Bedrock ↔
    // supported API) while the subprocess stays alive — a drift must
    // re-register so the toolset follows without a restart.
    // POO-356 review: the use_tool dispatcher entry is its OWN independent
    // switch (isUseToolDispatcherActive) — drift on EITHER entry re-registers.
    const includeLoadToolsDrifted = this._lastRegisteredIncludeLoadTools !== this.isOnDemandContextActive();
    const includeUseToolDrifted = this._lastRegisteredIncludeUseTool !== this.isUseToolDispatcherActive();
    // POO-533: the delegate tool's armed flag drifts when a policy lands or a
    // hidden/mini flip happens mid-process — either direction re-registers.
    const delegateDrifted = this._lastRegisteredAllowDelegate !== this.allowDelegate;
    // POO-614: the official sub-agent roster (live-read device cache) changed
    // underneath the registration — the delegate description carries the
    // roster section, so the next re-registration must bake the new one in.
    // Unarmed ↔ unarmed compares '' to '' and never drifts (the empty key
    // convention matches the Claude cache key's ::sa- part).
    const subAgentRosterDrifted = this._lastRegisteredSubAgentRosterKey !== this.currentSubAgentRosterKey();
    // POO-552 (U6): the send_chat_file armed flag drifts when a messaging
    // binding connects or drops mid-process — either direction re-registers.
    const chatFileDrifted = this._lastRegisteredAllowChatFileSend !== this.allowChatFileSend;
    // POO-566 D4: the plan-mode request's armed flag drifts between a
    // desktop attended turn and an unattended entry — either direction
    // re-registers so the toolset follows.
    const planModeRequestDrifted = this._lastRegisteredAllowPlanModeRequest !== this.allowPlanModeRequest;
    // POO-667 C0: the capability tools' armed flag drifts between an armed
    // turn (desktop + current-space bound, or paired headless) and a bare
    // turn — either direction re-registers so the toolset follows.
    const poloCapabilitiesDrifted = this._lastRegisteredAllowPoloCapabilities !== this.allowPoloCapabilities;
    // POO-260 批 3 真机修复（P1-①）：memory_search 的注册面旗标参与漂移——
    // 个人记忆通道事实翻转（开关缓存落地/切换）必须在下一轮重注册工具集。
    const memoryToolsDrifted = this._lastRegisteredAllowMemoryTools !== sessionMemoryChannelActive(this.config.session?.id || '');
    if (!ruiDrifted && !guiDrifted && !gapDrifted && !goalDrifted && !pctxDrifted && !cntDrifted && !pfwDrifted && !fileEditDrifted && !includeLoadToolsDrifted && !includeUseToolDrifted && !paDrifted && !delegateDrifted && !subAgentRosterDrifted && !chatFileDrifted && !planModeRequestDrifted && !poloCapabilitiesDrifted && !memoryToolsDrifted) {
      return;
    }
    this.debug(`session tool visibility changed (allowRequestUserInput=${this.allowRequestUserInput}, allowRenderUi=${this.allowRenderUi}, allowGenerateApp=${this.allowGenerateApp}, allowGoalUpdate=${this.allowGoalUpdate}, allowProjectContext=${this.allowProjectContext}, allowProjectAutomations=${sessionAllowsProjectAutomations(this.config.session?.id || '')}, includeLoadToolsDrifted=${includeLoadToolsDrifted}, includeUseToolDrifted=${includeUseToolDrifted}, delegateDrifted=${delegateDrifted}, subAgentRosterDrifted=${subAgentRosterDrifted}, chatFileDrifted=${chatFileDrifted}, planModeRequestDrifted=${planModeRequestDrifted}) — re-registering session tools`);
    this.sendSessionToolRegistration();
  }

  /**
   * Build structured Pi auth from connection config.
   * Returns a provider-aware credential object for the subprocess,
   * or null if no piAuthProvider is configured (falls back to legacy getApiKey).
   *
   * OAuth tokens from Polo AI (Claude Max, ChatGPT Plus, Copilot) are passed as
   * api_key type because they function as bearer tokens that the Pi SDK's provider
   * modules use directly. The OAuth exchange happens on the Polo AI side; by the time
   * it reaches Pi, it's just an access token.
   */
  private async getPiAuth(): Promise<{
    provider: string;
    credential:
      | { type: 'api_key'; key: string }
      | { type: 'oauth'; access: string; refresh: string; expires: number }
      | { type: 'iam'; accessKeyId: string; secretAccessKey: string; region?: string; sessionToken?: string }
  } | null> {
    const piAuthProvider = getBackendRuntime(this.config).piAuthProvider;
    if (!piAuthProvider) return null;

    try {
      const credentialManager = getCredentialManager();
      const slug = this.config.connectionSlug || 'pi';

      if (this.config.authType === 'oauth') {
        const oauth = await credentialManager.getLlmOAuth(slug);
        if (oauth?.accessToken) {
          // Copilot: pass full OAuth credential so the Pi SDK can derive the
          // correct API endpoint from the Copilot token's proxy-ep field.
          // The refresh token is the GitHub access token used to obtain fresh
          // Copilot tokens when they expire (~1 hour).
          if (piAuthProvider === 'github-copilot' && oauth.refreshToken) {
            this.debug(`Retrieved Copilot OAuth credential for Pi provider: ${piAuthProvider}`);
            return {
              provider: piAuthProvider,
              credential: {
                type: 'oauth',
                access: oauth.accessToken,
                refresh: oauth.refreshToken,
                expires: oauth.expiresAt ?? 0,
              },
            };
          }
          // Other OAuth providers: pass as api_key (bearer token)
          this.debug(`Retrieved OAuth access token for Pi provider: ${piAuthProvider}`);
          return {
            provider: piAuthProvider,
            credential: { type: 'api_key', key: oauth.accessToken },
          };
        }
      } else if (this.config.authType === 'iam_credentials') {
        // AWS IAM credentials — pass structured fields so the subprocess can
        // identify the credential type. Actual AWS env var injection happens
        // at spawn time (see spawnSubprocess) for proper process isolation.
        const iam = await credentialManager.getLlmIamCredentials(slug);
        if (iam) {
          this.debug(`Retrieved IAM credentials for Pi provider: ${piAuthProvider}`);
          return {
            provider: piAuthProvider,
            credential: {
              type: 'iam',
              accessKeyId: iam.accessKeyId,
              secretAccessKey: iam.secretAccessKey,
              region: iam.region,
              sessionToken: iam.sessionToken,
            },
          };
        }
      } else {
        // API key-based connections.
        // NOTE: authType === 'environment' (e.g. Bedrock with ~/.aws/credentials)
        // intentionally falls through here, finds no API key, and returns null.
        // The subprocess inherits process.env which contains the AWS credential chain.
        const apiKey = await credentialManager.getLlmApiKey(slug);
        if (apiKey) {
          this.debug(`Retrieved API key credential for Pi provider: ${piAuthProvider}`);
          return {
            provider: piAuthProvider,
            credential: { type: 'api_key', key: apiKey },
          };
        }
      }

      this.debug(`No credentials found for Pi provider: ${piAuthProvider}`);
      return null;
    } catch (error) {
      this.debug(`Failed to retrieve Pi auth: ${error}`);
      return null;
    }
  }

  private resolveInvocationProxyUpstream(
    piAuth: Awaited<ReturnType<PiAgent['getPiAuth']>>,
    runtime: ReturnType<typeof getBackendRuntime>,
  ): string | undefined {
    if (runtime.baseUrl?.trim()) return runtime.baseUrl.trim();
    if (piAuth?.credential.type === 'oauth') {
      const endpoint = piAuth.credential.access.match(/proxy-ep=([^;]+)/)?.[1];
      if (endpoint) return `https://${endpoint.replace(/^proxy\./, 'api.')}`;
    }
    const provider = piAuth?.provider || runtime.piAuthProvider;
    return provider ? getPiProviderBaseUrl(provider) : undefined;
  }

  private createInvocationCapability(
    provider: string | undefined,
    credential: string | undefined,
  ): string | undefined {
    if (provider !== 'openai-codex' || !credential) return undefined;
    try {
      const parts = credential.split('.');
      if (parts.length !== 3) return undefined;
      const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf-8')) as {
        'https://api.openai.com/auth'?: { chatgpt_account_id?: unknown };
      };
      const accountId = payload['https://api.openai.com/auth']?.chatgpt_account_id;
      if (typeof accountId !== 'string' || !accountId) return undefined;
      const encode = (value: unknown) =>
        Buffer.from(JSON.stringify(value), 'utf-8').toString('base64url');
      return [
        encode({ alg: 'none', typ: 'JWT', polo: 'loopback-capability' }),
        encode({
          'https://api.openai.com/auth': { chatgpt_account_id: accountId },
          jti: randomUUID(),
        }),
        randomBytes(32).toString('base64url'),
      ].join('.');
    } catch {
      return undefined;
    }
  }

  private async configureInvocationCredentialProxy(
    piAuth: Awaited<ReturnType<PiAgent['getPiAuth']>>,
    legacyApiKey: string | null | undefined,
    runtime: ReturnType<typeof getBackendRuntime>,
  ): Promise<{
    apiKey: string;
    piAuth: Awaited<ReturnType<PiAgent['getPiAuth']>>;
    credentialProxy?: { baseUrl: string; capability: string };
    /**
     * POO-488 review P0-1: the credential proxy ALONE does not mean managed
     * search. CLI self-supplied-key turns also get a passthrough proxy (no
     * managedPolicy), which only admits the model routes — routing their
     * search through the gateway's managed channels would break provider-
     * native search. Managed search is derived from the managed fact itself
     * (managedBilling present), never from the proxy shape.
     */
    managedSearch?: boolean;
  }> {
    if (this.sessionStorage.owner !== 'cli' && !this.config.managedBilling) {
      return { apiKey: legacyApiKey || '', piAuth };
    }
    if (piAuth?.credential.type === 'iam') {
      throw new Error('CLI credential isolation does not support direct IAM model subprocess credentials');
    }

    const upstreamBaseUrl = this.resolveInvocationProxyUpstream(piAuth, runtime);
    if (!upstreamBaseUrl) {
      throw new Error(`Could not determine loopback credential proxy upstream for ${piAuth?.provider || 'Pi provider'}`);
    }
    const credential = piAuth?.credential.type === 'oauth'
      ? piAuth.credential.access
      : piAuth?.credential.type === 'api_key'
        ? piAuth.credential.key
        : legacyApiKey ?? undefined;
    const provider = piAuth?.provider || runtime.piAuthProvider;
    const credentialHeaders = provider === 'anthropic'
      ? [{ name: 'x-api-key', format: 'raw' as const }]
      : provider === 'google'
        ? [{ name: 'x-goog-api-key', format: 'raw' as const }]
        : provider === 'azure-openai-responses'
          ? [{ name: 'api-key', format: 'raw' as const }]
          : [{ name: 'authorization', format: 'bearer' as const }];
    if (this.invocationCredentialProxy) {
      this.invocationCredentialProxy.updateTarget({
        upstreamBaseUrl,
        credential,
        credentialHeaders,
      });
    } else {
      this.invocationCredentialProxy = await startInvocationCredentialProxy({
        upstreamBaseUrl,
        credential,
        credentialHeaders,
      }, {
        capability: this.createInvocationCapability(provider, credential),
        billing: this.config.managedBilling,
        assertExecutionCurrent: this.config.assertExecutionCurrent,
      });
    }
    const capability = this.invocationCredentialProxy.capability;
    const childPiAuth = piAuth
      ? {
          provider: piAuth.provider,
          credential: piAuth.credential.type === 'oauth'
            ? {
                type: 'oauth' as const,
                access: capability,
                refresh: capability,
                // Parent runtime refreshes the real OAuth identity and rotates
                // the proxy target. The child must never try to refresh using
                // its opaque local capability, even for very long executions.
                expires: Number.MAX_SAFE_INTEGER,
              }
            : { type: 'api_key' as const, key: capability },
        }
      : null;
    return {
      apiKey: capability,
      piAuth: childPiAuth,
      credentialProxy: {
        baseUrl: this.invocationCredentialProxy.url,
        capability,
      },
      managedSearch: !!this.config.managedBilling,
    };
  }

  private async pushCredentialUpdateToSubprocess(
    piAuth: Awaited<ReturnType<PiAgent['getPiAuth']>>,
  ): Promise<void> {
    if (!piAuth || !this.subprocess) return;
    const proxyAuth = await this.configureInvocationCredentialProxy(
      piAuth,
      undefined,
      getBackendRuntime(this.config),
    );
    if (proxyAuth.piAuth) {
      this.send({ type: 'token_update', piAuth: proxyAuth.piAuth });
    }
  }

  /**
   * Build AWS environment variables from piAuth credentials for the subprocess.
   *
   * The Pi SDK's Bedrock provider reads from the AWS default credential chain
   * (env vars), not from Pi AuthStorage. We inject at spawn time so credentials
   * are scoped to the subprocess and don't leak to the main process.
   *
   * NOTE: IAM credentials (especially STS session tokens) are immutable after
   * spawn — they cannot be refreshed in a running subprocess. Long sessions
   * with temporary credentials (~1h STS tokens) will fail on expiry.
   */
  private buildAwsEnv(
    piAuth: Awaited<ReturnType<PiAgent['getPiAuth']>>,
    runtime: { piAuthProvider?: string },
  ): Record<string, string> {
    if (runtime.piAuthProvider !== 'amazon-bedrock') return {};

    const env: Record<string, string> = {};

    if (piAuth?.credential.type === 'iam') {
      env.AWS_ACCESS_KEY_ID = piAuth.credential.accessKeyId;
      env.AWS_SECRET_ACCESS_KEY = piAuth.credential.secretAccessKey;
      if (piAuth.credential.region) env.AWS_REGION = piAuth.credential.region;
      if (piAuth.credential.sessionToken) env.AWS_SESSION_TOKEN = piAuth.credential.sessionToken;
      this.debug('Injecting IAM credentials into subprocess env for AWS SDK');
    }

    // Defensive: force HTTP/1.1 for Bedrock. AWS SDK v3 defaults to HTTP/2
    // (NodeHttp2Handler) which can be incompatible with Bun/Electron runtimes.
    if (!process.env.AWS_BEDROCK_FORCE_HTTP1) {
      env.AWS_BEDROCK_FORCE_HTTP1 = '1';
    }

    return env;
  }

  /**
   * Refresh OAuth tokens and push updated credentials to the running subprocess.
   * Handles both Copilot (Pi SDK) and ChatGPT Plus token refresh.
   */
  private async refreshAndPushTokens(): Promise<void> {
    if (this.config.authType !== 'oauth') return;

    const slug = this.config.connectionSlug || 'pi';

    // Global mutex — if another PiAgent instance on the same connection slug
    // is already refreshing, just wait for that to finish and push the
    // (now-fresh) credentials to our subprocess.
    const existing = PiAgent.globalRefreshMutex.get(slug);
    if (existing) {
      this.debug(`Waiting on existing refresh for slug "${slug}"`);
      await existing;
      // The other instance refreshed the credential store — push to our subprocess
      if (this.subprocess) {
        const piAuth = await this.getPiAuth();
        if (piAuth) {
          await this.pushCredentialUpdateToSubprocess(piAuth);
          this.debug('Pushed credentials refreshed by sibling instance');
        }
      }
      return;
    }

    const refreshPromise = (async () => {
      const piAuthProvider = getBackendRuntime(this.config).piAuthProvider;
      const credentialManager = getCredentialManager();
      const stored = await credentialManager.getLlmOAuth(slug);

      if (!stored?.refreshToken) {
        this.debug('No refresh token available — re-auth required');
        this.onBackendAuthRequired?.('No refresh token — please sign in again');
        return;
      }

      try {
        if (piAuthProvider === 'github-copilot') {
          // Copilot: refresh the short-lived Copilot token using the GitHub access token
          const { refreshGitHubCopilotToken } = await import('@mariozechner/pi-ai/oauth');
          const newCreds = await refreshGitHubCopilotToken(stored.refreshToken);
          await credentialManager.setLlmOAuth(slug, {
            accessToken: newCreds.access,
            refreshToken: newCreds.refresh,
            expiresAt: newCreds.expires,
          });
        } else {
          // ChatGPT Plus: use existing refresh utility
          const newTokens = await refreshChatGptTokens(stored.refreshToken);
          await credentialManager.setLlmOAuth(slug, {
            accessToken: newTokens.accessToken,
            idToken: newTokens.idToken,
            refreshToken: newTokens.refreshToken,
            expiresAt: newTokens.expiresAt,
          });
        }
        this.debug('Token refresh successful');

        // Push refreshed credentials to running subprocess
        if (this.subprocess) {
          const piAuth = await this.getPiAuth();
          if (piAuth) {
            await this.pushCredentialUpdateToSubprocess(piAuth);
            this.debug('Pushed refreshed credentials to subprocess');
          }
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.debug(`Token refresh failed: ${msg}`);
        this.onBackendAuthRequired?.(`Token refresh failed: ${msg}`);
      }
    })();

    // Store in both instance and global mutex
    this.tokenRefreshInProgress = refreshPromise;
    PiAgent.globalRefreshMutex.set(slug, refreshPromise);

    try {
      await refreshPromise;
    } finally {
      this.tokenRefreshInProgress = null;
      // Only clear global if it's still our promise (no newer refresh started)
      if (PiAgent.globalRefreshMutex.get(slug) === refreshPromise) {
        PiAgent.globalRefreshMutex.delete(slug);
      }
    }
  }

  /**
   * Retrieve API key from the credential manager for subprocess injection.
   * Legacy fallback when piAuthProvider is not set.
   * The subprocess expects a single API key string (passed via init.apiKey).
   */
  private async getApiKey(): Promise<string | null> {
    try {
      const credentialManager = getCredentialManager();
      const slug = this.config.connectionSlug || 'pi';

      // Try LLM OAuth first (for OAuth-based connections)
      const oauth = await credentialManager.getLlmOAuth(slug);
      if (oauth?.accessToken) {
        this.debug('Retrieved API key from LLM OAuth');
        return oauth.accessToken;
      }

      // Try Anthropic API key
      const apiKey = await credentialManager.getApiKey();
      if (apiKey) {
        this.debug('Retrieved Anthropic API key');
        return apiKey;
      }

      this.debug('No API keys found for Pi agent');
      return null;
    } catch (error) {
      this.debug(`Failed to retrieve API key: ${error}`);
      return null;
    }
  }

  /**
   * Send a JSONL command to the subprocess stdin.
   */
  private send(cmd: Record<string, unknown>): void {
    if (!this.subprocess?.stdin?.writable) {
      this.debug('Cannot send to subprocess: stdin not writable');
      return;
    }
    const line = JSON.stringify(cmd);
    this.subprocess.stdin.write(line + '\n');
  }

  /**
   * Parse a JSONL line from subprocess stdout and dispatch by type.
   */
  private handleLine(line: string): void {
    if (!line.trim()) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      this.debug(`Invalid JSONL from subprocess: ${line.slice(0, 200)}`);
      return;
    }

    const type = msg.type as string;

    if (type !== 'error') {
      this.resetSubprocessErrorDedup();
    }

    switch (type) {
      case 'ready':
        if (msg.sessionId) {
          this.piSessionId = msg.sessionId as string;
          this.config.onSdkSessionIdUpdate?.(this.piSessionId!);
        }
        // POO-502: the ack fallback at turn end is gated on the LIVE
        // subprocess' capability declaration (old workers keep the old
        // behaviour — steers count as handed off, nothing is reported).
        this.subprocessSteerAckSupported = Array.isArray(msg.capabilities)
          && (msg.capabilities as unknown[]).includes('steer_ack');
        this.subprocessReadyResolve?.();
        break;

      case 'steer_ack': {
        // POO-502: the worker's answer to one id-bearing steer.
        // accepted:true  → the base handed the message to the model; retire.
        // accepted:false → not delivered (rejected at admission, queueing
        //                  threw, or left queued at turn finalize); report so
        //                  the session layer re-queues it as an ordinary
        //                  message. Same enqueue as prompt_dispatched: the
        //                  event is buffered by the queue and consumed by the
        //                  running turn's drain (arrives before the terminal).
        const steerId = msg.id as string;
        const sentText = this.pendingSteerAcks.get(steerId);
        if (sentText === undefined) {
          this.debug(`steer_ack for unknown/stale steer id ${steerId} — dropped`);
          break;
        }
        this.pendingSteerAcks.delete(steerId);
        if (msg.accepted !== true) {
          if (this.suppressSteerReports) {
            // POO-502 r3 (P1): a late ack arriving during/after a USER stop —
            // the stop must not auto-start new turns ("stopping means do not
            // start new turns"); the session layer restores the text to the
            // input box together with the other queued messages.
            this.debug(`steer ${steerId} not accepted during a user stop — dropped silently`);
            break;
          }
          this.debug(`steer ${steerId} was not accepted — reporting undelivered`);
          this.eventQueue.enqueue({ type: 'steer_undelivered', message: sentText });
        }
        break;
      }

      case 'event':
        if (typeof msg.canonicalTurnId === 'string' && msg.canonicalTurnId !== this.getCanonicalTurnId()) break;
        // Pi SDK event -- forward through PiEventAdapter
        this.handleSubprocessEvent(msg.event as Record<string, unknown>);
        break;

      case 'pre_tool_use_request':
        // Subprocess needs permission check + transforms before tool execution
        this.handlePreToolUseRequest(msg as {
          requestId: string;
          canonicalTurnId?: string;
          toolName: string;
          toolCallId?: string;
          input: Record<string, unknown>;
        });
        break;

      case 'tool_execute_request':
        // Subprocess wants main process to execute a proxy tool (MCP/API/session)
        this.handleToolExecuteRequest(msg as {
          requestId: string;
          canonicalTurnId?: string;
          toolName: string;
          args: Record<string, unknown>;
          toolCallId?: string;
        });
        break;

      // POO-533 换脑底座: brain tool execution + structured return.
      case 'delegate_tool_request':
        void this.handleDelegateToolRequest(msg as {
          delegateId: string;
          requestId: string;
          toolName: string;
          args: Record<string, unknown>;
        });
        break;

      case 'delegate_result': {
        const runId = msg.id as string;
        const pending = this.pendingDelegates.get(runId);
        if (pending) {
          this.pendingDelegates.delete(runId);
          pending.resolve(msg.result as import('./delegate/contract.ts').DelegateResultMessage['result']);
        } else {
          // 迟到的交回（已被超时/取消结算）：交回本体丢弃，但**用量补记账**
          // （审查阻塞 8——超时结算先落终态并发了 delegate_cancel，上游的
          // 用量随后才到，预算不丢计量）。POO-609（C2 审查 R1）：按尝试计数
          // 的 toolCalls 同样带出（非空才带——协议可选字段）。
          this.debug(`[PiAgent] delegate_result for settled id ${runId} — late usage recorded`);
          const late = msg.result as import('./delegate/contract.ts').DelegateResultMessage['result'] | null;
          if (late) {
            this.onDelegateLateResult?.(runId, {
              usage: late.usage,
              model: late.model,
              ...(late.toolCalls !== undefined && Object.keys(late.toolCalls).length > 0 ? { toolCalls: late.toolCalls } : {}),
            });
          }
        }
        break;
      }

      case 'mini_completion_result':
        // Response to a mini_completion request
        this.handleMiniCompletionResult(msg);
        break;

      case 'llm_query_result': {
        // Response to an llm_query request
        const id = msg.id as string;
        const pending = this.pendingLlmQueries.get(id);
        if (pending) {
          this.pendingLlmQueries.delete(id);
          const result = msg.result as LLMQueryResult | null;
          if (result) {
            pending.resolve(result);
          } else {
            const errorMessage = typeof msg.errorMessage === 'string' ? msg.errorMessage : 'llm_query failed';
            pending.reject(new Error(errorMessage));
          }
        }
        break;
      }

      case 'ensure_session_ready_result':
        // Response to an ensure_session_ready request
        this.handleEnsureSessionReadyResult(msg);
        break;

      case 'compact_result':
        // Response to a compact request
        this.handleCompactResult(msg);
        break;

      // POO-479 unit 2: the set_auto_compaction RPC initiator is gone — the
      // engine's auto-compaction is pinned OFF on the worker's settings
      // manager, so there is nothing to toggle and no result to await.

      case 'update_runtime_config_result':
        // Response to a runtime config refresh request
        this.handleRuntimeConfigUpdateResult(msg);
        break;

      case 'session_id_update':
        // Pi session ID changed
        if (msg.sessionId) {
          this.piSessionId = msg.sessionId as string;
          this.config.onSdkSessionIdUpdate?.(this.piSessionId!);
        }
        break;

      case 'error': {
        if (typeof msg.canonicalTurnId === 'string' && msg.canonicalTurnId !== this.getCanonicalTurnId()) break;
        const errorCode = typeof msg.code === 'string' ? msg.code : undefined;
        const rawMessage = String(msg.message || 'Unknown subprocess error');

        this.debug(`Subprocess error${errorCode ? ` (${errorCode})` : ''}: ${rawMessage}`);
        const errorMsg = rawMessage.toLowerCase();

        // Detect auth errors and attempt token refresh for OAuth connections
        if (this.config.authType === 'oauth' && (
          errorMsg.includes('401') ||
          errorMsg.includes('421') ||
          errorMsg.includes('unauthorized') ||
          errorMsg.includes('misdirected') ||
          (errorMsg.includes('token') && errorMsg.includes('expired')) ||
          errorMsg.includes('authentication')
        )) {
          this.debug('Auth error detected from subprocess, attempting token refresh');
          this.refreshAndPushTokens().catch(err => {
            this.debug(`Token refresh after auth error failed: ${err}`);
          });
        }

        // Reject any pending mini completions so errors propagate immediately.
        // mini_completion_error is an internal utility-path failure (title/summarization)
        // and should not surface as a user-visible chat error.
        for (const [id, pending] of this.pendingMiniCompletions) {
          pending.reject(new Error(rawMessage));
          this.pendingMiniCompletions.delete(id);
        }

        // Same treatment for pending llm_query calls. llm_query_error is also an
        // internal utility-path code (call_llm): the dual-emit from the subprocess
        // means a targeted `llm_query_result` is sent alongside this generic `error`
        // to reject the specific pending promise — this loop is the defensive cleanup
        // for queries that never got a targeted result (subprocess crash, etc.).
        for (const [id, pending] of this.pendingLlmQueries) {
          pending.reject(new Error(rawMessage));
          this.pendingLlmQueries.delete(id);
        }

        if (errorCode === 'mini_completion_error' || errorCode === 'llm_query_error') {
          this.debug(`Ignoring ${errorCode} subprocess error in chat stream`);
          break;
        }

        // Reject pending ensure_session_ready requests (used by branch preflight)
        for (const [id, pending] of this.pendingEnsureSessionReady) {
          pending.reject(new Error(rawMessage));
          this.pendingEnsureSessionReady.delete(id);
        }

        // Reject pending compact requests
        for (const [id, pending] of this.pendingCompactions) {
          pending.reject(new Error(rawMessage));
          this.pendingCompactions.delete(id);
        }
        for (const [id, pending] of this.pendingRuntimeConfigUpdates) {
          pending.reject(new Error(rawMessage));
          this.pendingRuntimeConfigUpdates.delete(id);
        }

        // Suppress repeated identical errors to prevent a broken subprocess
        // from flooding the user's session (e.g. EFAULT loop).
        if (rawMessage === this.lastSubprocessError) {
          this.subprocessErrorRepeatCount++;
          if (this.subprocessErrorRepeatCount > PiAgent.MAX_IDENTICAL_SUBPROCESS_ERRORS) {
            this.debug(`Suppressing repeated subprocess error (${this.subprocessErrorRepeatCount}x): ${rawMessage}`);
            break;
          }
        } else {
          this.lastSubprocessError = rawMessage;
          this.subprocessErrorRepeatCount = 1;
        }

        const parsed = parseError(new Error(rawMessage));
        if (parsed.code !== 'unknown_error') {
          this.eventQueue.enqueue({ type: 'typed_error', error: parsed });
        } else {
          this.eventQueue.enqueue({
            type: 'error',
            message: `Pi subprocess error: ${rawMessage}`,
          });
        }

        // Note: The subprocess should follow this with a synthetic agent_end event
        // which will call eventQueue.complete(). If it doesn't, handleSubprocessExit()
        // will complete the queue when the process exits.
        break;
      }

      default:
        this.debug(`Unknown subprocess message type: ${type}`);
    }
  }

  /**
   * Forward a Pi SDK event from the subprocess through the event adapter.
   */
  private handleSubprocessEvent(event: Record<string, unknown>): void {
    // The subprocess sends Pi SDK AgentSessionEvent objects serialized as JSON.
    // Feed them through PiEventAdapter to convert to Polo AIEvents.

    const eventType = event.type as string;
    let adaptedEvent = event;

    if (eventType === 'tool_execution_start') {
      // Deterministic metadata bridge: if subprocess event lacks toolMetadata,
      // inject metadata captured from pre_tool_use_request before stripping.
      const toolCallId = event.toolCallId as string | undefined;
      const existingMeta = event.toolMetadata as { intent?: string; displayName?: string } | undefined;
      if (toolCallId && !existingMeta) {
        const cached = this.preToolMetadataByCallId.get(toolCallId);
        if (cached && (cached.intent || cached.displayName)) {
          adaptedEvent = {
            ...event,
            toolMetadata: {
              intent: cached.intent,
              displayName: cached.displayName,
              source: 'interceptor',
            },
          };
          this.debug(`Injected pre-tool metadata for ${toolCallId} from bridge cache`);
        }
      }
    }

    if (eventType === 'tool_execution_end') {
      const toolCallId = event.toolCallId as string | undefined;
      if (toolCallId) {
        this.preToolMetadataByCallId.delete(toolCallId);
      }
    }

    // Adapt event to PoloAiEvents
    // The event adapter expects typed PiAgentEvent/AgentSessionEvent objects,
    // but since we're receiving plain JSON, we cast through unknown.
    for (const agentEvent of this.adapter.adaptEvent(adaptedEvent as any)) {
      // Track Read tool calls for prerequisite checking
      if (agentEvent.type === 'tool_start' && agentEvent.toolName === 'Read') {
        this.prerequisiteManager.trackReadTool(agentEvent.input as Record<string, unknown>);
      }
      // Reset prerequisite state on compaction (LLM loses guide content)
      if (agentEvent.type === 'info' && typeof agentEvent.message === 'string' && agentEvent.message.startsWith('Compacted')) {
        this.resetPrerequisiteState();
        // POO-357 Step 3b: auto-compaction completed (the adapter emits this
        // "Compacted…" info on compaction_end success) — same emitted-set reset
        // as the manual /compact RPC path, so post-compact dispatcher turns
        // re-emit the delivered inline schemas.
        this.handleContextCompacted();
      }

      // Fire PostToolUse / PostToolUseFailure hook events (fire-and-forget)
      if (agentEvent.type === 'tool_result') {
        const hookEvent = agentEvent.isError ? 'PostToolUseFailure' : 'PostToolUse';
        this.emitAutomationEvent(hookEvent, {
          hook_event_name: hookEvent,
          tool_name: agentEvent.toolName ?? (event.toolName as string) ?? 'unknown',
          tool_input: agentEvent.input,
          ...(agentEvent.isError
            ? { error: typeof agentEvent.result === 'string' ? agentEvent.result : undefined }
            : { tool_response: typeof agentEvent.result === 'string' ? agentEvent.result : undefined }),
        });
      }

      this.eventQueue.enqueue(agentEvent);
    }

    // POO-479 unit 4: the queue terminates on the worker's final agent_end —
    // the turn runtime always releases exactly one (polo_turn_end rides in
    // front of it as turn_outcome). The adapter's overflow-driven
    // shouldCompleteQueue gate is gone with the deleted state machine.
    if (eventType === 'agent_end') {
      // POO-502 turn-end fallback: acks the worker never sent (crash, lost
      // reply) are reported undelivered BEFORE the queue completes — after
      // the terminal the main process stops consuming. The ack path itself
      // retires entries; only never-acked ones survive to here.
      this.flushPendingSteerAcksAsUndelivered();
      this.eventQueue.complete();
    }
  }

  /**
   * POO-502 r4 (P2): the session layer's stop teardown latches reporting
   * BEFORE its await windows (goal-pause durable flush) open — a steer report
   * landing inside them clears silently instead of re-queueing behind the
   * teardown. The latch is per-turn: chatImpl resets it.
   */
  beginStopTeardown(): void {
    this.suppressSteerReports = true;
  }

  /**
   * POO-502: report every still-unacknowledged steer as `steer_undelivered`
   * (gated on the subprocess' steer_ack capability — without it the old
   * "treated as handed off" behaviour stands). Called at turn end on all
   * exits: the worker's final agent_end, abort() and forceAbort(), plus the
   * subprocess-death exits (handleSubprocessExit / spawn error).
   * POO-502 r3 (P1): a USER stop clears silently instead — the session layer
   * restores the texts to the input box; reporting would auto-queue them into
   * the just-emptied queue and start a new turn the user asked to stop.
   */
  private flushPendingSteerAcksAsUndelivered(): void {
    if (this.pendingSteerAcks.size === 0) return;
    if (this.suppressSteerReports) {
      this.debug(`user stop — ${this.pendingSteerAcks.size} unacknowledged steer(s) cleared without reporting`);
      this.pendingSteerAcks.clear();
      return;
    }
    if (!this.subprocessSteerAckSupported) return;
    for (const [, text] of this.pendingSteerAcks) {
      this.eventQueue.enqueue({ type: 'steer_undelivered', message: text });
    }
    this.debug(`turn ended with ${this.pendingSteerAcks.size} unacknowledged steer(s) — reporting undelivered`);
    this.pendingSteerAcks.clear();
  }

  /**
   * POO-481 (plan §4): answer one `polo_plan_verify` request on the worker
   * protocol. `verdict` shape: `{ overall, items: [{ id, passed, note? }],
   * summary }`. U5: the SessionManager's chat loop answers the request after
   * running the real verification query; `cancelProcessing` / agent teardown
   * abort the pending query WITHOUT answering (a cancel is never a verdict).
   */
  respondPlanVerify(response: { requestId: string; ok: boolean; verdict?: unknown; error?: string }): void {
    this.send({
      type: 'plan_verify_response',
      requestId: response.requestId,
      ok: response.ok,
      ...(response.verdict !== undefined ? { verdict: response.verdict } : {}),
      ...(response.error !== undefined ? { error: response.error } : {}),
    });
  }

  /**
   * POO-534 (plan §3.6): answer one `polo_pre_deliver_verify` request on the
   * worker protocol. `verdict` shape: `{ overall: 'passed'|'failed',
   * issues?: [{ kind, detail, sources? }] }` — ok:true + overall:'passed'
   * also carries the SKIPPED checks (no time / goal covered; POO-553 撤了
   * 花费闸): a skipped check reads as a pass on the worker side (FR-18: 回复里不提).
   */
  respondPreDeliverVerify(response: { requestId: string; ok: boolean; verdict?: unknown; error?: string }): void {
    this.send({
      type: 'pre_deliver_verify_response',
      requestId: response.requestId,
      ok: response.ok,
      ...(response.verdict !== undefined ? { verdict: response.verdict } : {}),
      ...(response.error !== undefined ? { error: response.error } : {}),
    });
  }

  /**
   * Handle a pre_tool_use_request from the subprocess.
   * Runs the centralized permission pipeline and sends the decision back.
   */
  private async handlePreToolUseRequest(req: {
    requestId: string;
    canonicalTurnId?: string;
    toolName: string;
    toolCallId?: string;
    input: Record<string, unknown>;
  }): Promise<void> {
    const { requestId, toolName, toolCallId, input } = req;
    if (this.managedFileOnly && !isManagedFileTool(toolName)) {
      this.send({ type: 'pre_tool_use_response', requestId, action: 'block', reason: MANAGED_TOOL_UNSUPPORTED });
      return;
    }
    try { this.config.assertExecutionCurrent?.(); } catch {
      this.send({ type: 'pre_tool_use_response', requestId, action: 'block', reason: 'CLI_EXECUTION_OWNER_REVOKED' });
      return;
    }
    const originalTurnId = req.canonicalTurnId ?? null;

    // POO-356 Plan A Step 3a — unwrap a use_tool dispatch FIRST so every
    // permission surface below (canonical-skill admission, PreToolUse
    // automation event, permission-mode checks, Ask-mode prompt) evaluates the
    // REAL inner tool with the inner arguments: the Ask dialog shows the inner
    // tool name + input, and a blocked inner tool blocks the whole dispatch.
    // Invalid unwraps (bad envelope, unknown/non-session names, stringified
    // arguments, recursive dispatch) are denied outright. Termination is
    // guaranteed by the unwrap's recursion guard (the inner name can never be
    // use_tool again).
    let effectiveToolName = toolName;
    let effectiveInput = input;
    let dispatchedBareName: string | null = null;
    if (toolName === USE_TOOL_TOOL_NAME_PREFIXED) {
      // POO-356 review — the dispatcher gate comes FIRST: on a session where
      // the use_tool dispatcher is not active (native on-demand models, and
      // every pre-3b state), a use_tool dispatch is blocked immediately,
      // BEFORE unwrapping, BEFORE the PreToolUse automation event, and BEFORE
      // any Ask-mode permission prompt could surface.
      if (!this.isUseToolDispatcherActive()) {
        this.send({
          type: 'pre_tool_use_response',
          requestId,
          action: 'block',
          reason: '[ERROR] mcp__session__use_tool is not available in this session: the tool dispatcher is not active. Use the tools already listed in your toolset instead.',
        });
        return;
      }
      const unwrapped = unwrapUseToolInvocation(input, bare => SESSION_TOOL_NAMES.has(bare));
      if (!unwrapped.ok) {
        this.send({ type: 'pre_tool_use_response', requestId, action: 'block', reason: unwrapped.message });
        return;
      }
      dispatchedBareName = unwrapped.bareName;
      effectiveToolName = `${SESSION_TOOL_NAME_PREFIX}${unwrapped.bareName}`;
      effectiveInput = unwrapped.args;
    }
    // A modified inner input (mode-check rewrite or Ask-approval rewrite) must
    // travel back to the subprocess in the use_tool envelope it arrived in.
    const rewrapDispatchedInput = (modified: Record<string, unknown>): Record<string, unknown> =>
      dispatchedBareName !== null ? { name: dispatchedBareName, arguments: modified } : modified;

    const respond = async (response: Record<string, unknown>) => {
      if (response.action === 'allow' || response.action === 'modify') {
        const denied = await this.checkCanonicalSkillUse(effectiveToolName, (response.input as Record<string, unknown> | undefined) ?? effectiveInput, originalTurnId);
        if (denied) { this.send({ type: 'pre_tool_use_response', requestId, action: 'block', reason: denied }); return; }
      }
      try { this.config.assertExecutionCurrent?.(); } catch {
        this.send({ type: 'pre_tool_use_response', requestId, action: 'block', reason: 'CLI_EXECUTION_OWNER_REVOKED' });
        return;
      }
      // POO-356: re-wrap a rewritten INNER input into the use_tool envelope
      // before it goes back to the subprocess (no-op for direct tool calls).
      if (response.action === 'modify' && typeof response.input === 'object' && response.input !== null) {
        response = { ...response, input: rewrapDispatchedInput(response.input as Record<string, unknown>) };
      }
      this.send(response);
    };
    const admissionDenied = await this.checkCanonicalSkillUse(effectiveToolName, effectiveInput, originalTurnId);
    if (admissionDenied) { await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason: admissionDenied }); return; }
    const debugSessionId = this.config.session?.id || this._sessionId;
    this.debug(`PreToolUse request from subprocess: ${toolName} (${requestId}, sessionId=${debugSessionId})`);

    // Capture metadata BEFORE centralized checks strip it out.
    // This bridge is deterministic and avoids relying solely on side-channel store lookups.
    const preIntent = typeof input._intent === 'string' ? input._intent : undefined;
    const preDisplayName = typeof input._displayName === 'string' ? input._displayName : undefined;
    if (toolCallId && (preIntent || preDisplayName)) {
      this.preToolMetadataByCallId.set(toolCallId, {
        intent: preIntent,
        displayName: preDisplayName,
        capturedAt: Date.now(),
      });
      this.debug(`Captured pre-tool metadata for ${toolName} (${toolCallId}, sessionId=${debugSessionId}): intent=${!!preIntent}, displayName=${!!preDisplayName}`);
    }

    // Fire PreToolUse automation event — await so automations run before tool
    // executes. POO-356: automations observe the REAL inner tool for a use_tool
    // dispatch, exactly like every other permission surface.
    await this.emitAutomationEvent('PreToolUse', {
      hook_event_name: 'PreToolUse',
      tool_name: effectiveToolName,
      tool_input: effectiveInput,
    });

    const rootPath = this.config.workspace.rootPath ?? this.workingDirectory;
    const workspaceSlug = extractWorkspaceSlug(rootPath, this.config.workspace.id);
    const sessionId = this.config.session?.id || this._sessionId;
    // POO-205 C5: RTK plans/data paths resolve to the session's ACTUAL store
    // directory when the host sent one.
    const sessionDir = this.resolveSessionDir();
    const plansFolderPath = sessionDir
      ? join(sessionDir, 'plans')
      : sessionId
        ? this.sessionStorage.getPlansPath(rootPath, sessionId)
        : undefined;
    const dataFolderPath = sessionDir
      ? join(sessionDir, 'data')
      : sessionId
        ? this.sessionStorage.getDataPath(rootPath, sessionId)
        : undefined;

    // Build RTK context fresh per call so toggling the preference takes
    // effect without restart. `getRtkPath()` is cached per process.
    const rtkContext: RtkContext | undefined = getRtkEnabled()
      ? { enabled: true, path: getRtkPath(), exclude: [] }
      : undefined;

    const canonicalDenied = await this.checkCanonicalSkillUse(effectiveToolName, effectiveInput, originalTurnId);
    if (canonicalDenied) {
      await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason: canonicalDenied });
      return;
    }
    const checkResult = runPreToolUseChecks({
      toolName: effectiveToolName,
      input: effectiveInput,
      sessionId,
      permissionMode: this.permissionManager.getPermissionMode(),
      workspaceRootPath: rootPath,
      workspaceId: workspaceSlug,
      plansFolderPath,
      dataFolderPath,
      workingDirectory: this.config.session?.workingDirectory,
      activeSourceSlugs: Array.from(this.sourceManager.getActiveSlugs()),
      allSourceSlugs: this.sourceManager.getAllSources().map(s => s.config.slug),
      hasSourceActivation: !!this.onSourceActivationRequest,
      permissionManager: this.permissionManager,
      prerequisiteManager: this.prerequisiteManager,
      rtkContext,
      localAccess: this.buildLocalAccessGuardInput(),
      onDebug: (msg) => this.debug(`PreToolUse(sessionId=${sessionId}): ${msg}`),
    });

    switch (checkResult.type) {
      case 'allow':
        // POO-365 (rule 04): a Bash call that will execute feeds the session's
        // last-cd base (LAS-25 cross-call `cd` tracking).
        if (effectiveToolName === 'Bash' && typeof effectiveInput.command === 'string') {
          this.noteBashCommandForScopeGuard(effectiveInput.command);
        }
        await respond({ type: 'pre_tool_use_response', requestId, action: 'allow' });
        return;

      case 'modify':
        if (effectiveToolName === 'Bash' && typeof effectiveInput.command === 'string') {
          this.noteBashCommandForScopeGuard(effectiveInput.command);
        }
        await respond({ type: 'pre_tool_use_response', requestId, action: 'modify', input: checkResult.input });
        return;

      case 'block': {
        const diagnostics = getPermissionModeDiagnostics(sessionId);
        this.debug(`__PERMISSION_BLOCK__${JSON.stringify({
          sessionId,
          toolName,
          effectiveMode: diagnostics.permissionMode,
          modeVersion: diagnostics.modeVersion,
          changedBy: diagnostics.lastChangedBy,
          changedAt: diagnostics.lastChangedAt,
          reason: checkResult.reason,
        })}`);
        await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason: checkResult.reason });
        return;
      }

      case 'source_activation_needed': {
        const { sourceSlug, sourceExists } = checkResult;
        this.debug(`PreToolUse(sessionId=${sessionId}): Source "${sourceSlug}" not active, attempting activation...`);

        if (this.onSourceActivationRequest) {
          try {
            const activated = await this.onSourceActivationRequest(sourceSlug);
            if (!activated) {
              const reason = sourceExists
                ? `Source "${sourceSlug}" is not active. Activate it by @mentioning it in your message or via the source icon at the bottom of the input field.`
                : `Source "${sourceSlug}" is not available yet. It needs to be created and configured first.`;
              await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason });
              return;
            }
            const originalAfterActivation = await this.checkCanonicalSkillUse(effectiveToolName, effectiveInput, originalTurnId);
            if (originalAfterActivation) { await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason: originalAfterActivation }); return; }
            this.debug(`PreToolUse(sessionId=${sessionId}): Source "${sourceSlug}" activated successfully`);
            this.eventQueue.enqueue({
              type: 'source_activated' as const,
              sourceSlug,
              originalMessage: this.getCurrentTurnUserMessage() ?? '',
            });
          } catch (err) {
            const reason = sourceExists
              ? `Source "${sourceSlug}" could not be activated: ${err}`
              : `Source "${sourceSlug}" is not available yet. It needs to be created and configured first.`;
            await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason });
            return;
          }
        }

        const canonicalAfterActivation = await this.checkCanonicalSkillUse(effectiveToolName, effectiveInput, originalTurnId);
        if (canonicalAfterActivation) {
          await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason: canonicalAfterActivation });
          return;
        }
        // Re-run pipeline after activation
        const postResult = runPreToolUseChecks({
          toolName: effectiveToolName,
          input: effectiveInput,
          sessionId,
          permissionMode: this.permissionManager.getPermissionMode(),
          workspaceRootPath: rootPath,
          workspaceId: workspaceSlug,
          plansFolderPath,
          dataFolderPath,
          workingDirectory: this.config.session?.workingDirectory,
          activeSourceSlugs: Array.from(this.sourceManager.getActiveSlugs()),
          allSourceSlugs: this.sourceManager.getAllSources().map(s => s.config.slug),
          hasSourceActivation: !!this.onSourceActivationRequest,
          permissionManager: this.permissionManager,
          prerequisiteManager: this.prerequisiteManager,
          rtkContext,
          localAccess: this.buildLocalAccessGuardInput(),
          onDebug: (msg) => this.debug(`PreToolUse(sessionId=${sessionId}): ${msg}`),
        });

        if (postResult.type === 'modify') {
          if (effectiveToolName === 'Bash' && typeof effectiveInput.command === 'string') {
            this.noteBashCommandForScopeGuard(effectiveInput.command);
          }
          await respond({ type: 'pre_tool_use_response', requestId, action: 'modify', input: postResult.input });
        } else if (postResult.type === 'block') {
          await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason: postResult.reason });
        } else if (postResult.type === 'prompt') {
          // POO-365 (rule 09 continuation): a prompt raised AFTER activation
          // (e.g. ask-mode bash, or a folder card) follows the exact same
          // prompt path as the direct case — it must never fall through to a
          // silent allow.
          await this.respondToPromptCheckResult(respond, requestId, postResult, effectiveToolName);
        } else {
          if (effectiveToolName === 'Bash' && typeof effectiveInput.command === 'string') {
            this.noteBashCommandForScopeGuard(effectiveInput.command);
          }
          await respond({ type: 'pre_tool_use_response', requestId, action: 'allow' });
        }
        return;
      }

      case 'call_llm_intercept':
      case 'spawn_session_intercept':
      // POO-533 (H2): delegate is a proxy tool handled via tool_execute_request
      // (its real gate is the session layer's allowDelegate flag + the
      // coordinator's tier re-judgment) — just allow.
      case 'delegate_intercept':
        // These tools are proxy tools handled via tool_execute_request — just allow
        await respond({ type: 'pre_tool_use_response', requestId, action: 'allow' });
        return;

      case 'prompt': {
        await this.respondToPromptCheckResult(respond, requestId, checkResult, effectiveToolName);
        return;
      }
    }
  }

  /**
   * POO-365: the single prompt path for every `prompt` pipeline result — used
   * by both the direct `case 'prompt'` and the post-source-activation re-run.
   *
   * POO-412 (rules 12/13/14): a `local_folder_access` prompt reaches this
   * path when the effective mode is ask (attended or not), or when the
   * session is unattended in any mode (rule 14); only a non-ask mode with an
   * attended session skips the card (rule 13).
   *
   * POO-425 (rules 12/14): the three asking card types (`local_folder_access`,
   * `computer_search`, `catastrophic_command`) fail CLOSED when the capability
   * bit is false or no handler exists — the model gets the unattended
   * guidance and the turn continues. All other types keep the legacy "no
   * handler → allow" fail-open.
   *
   * - with a handler → one card carrying `subject` / `grant` (rule 03/14);
   *   `canRememberForSession` is `grant.session` — the SAME source as Claude.
   * - deny → the target-aware guidance text (rule 07) for the asking types.
   */
  private async respondToPromptCheckResult(
    respond: (response: Record<string, unknown>) => Promise<void>,
    requestId: string,
    checkResult: Extract<PreToolUseCheckResult, { type: 'prompt' }>,
    effectiveToolName: string
  ): Promise<void> {
    const gated = isUnattendedGatedPromptType(checkResult.promptType);
    const denyReason = gated ? requestDeniedReason(checkResult) : 'Permission denied by user.';

    if (!this.onPermissionRequest || (gated && !this.allowLocalFolderAsking)) {
      if (gated) {
        // Rule 12: unattended (or handler-less) sessions fail CLOSED — the
        // model gets the remediation guidance and the turn continues.
        this.debug(`PreToolUse: ${checkResult.promptType} denied without card (canAsk=${this.allowLocalFolderAsking}, hasHandler=${!!this.onPermissionRequest})`);
        await respond({ type: 'pre_tool_use_response', requestId, action: 'block', reason: unattendedRequestReason(checkResult) });
        return;
      }
      // No permission handler — allow (legacy behavior for other types)
      if (checkResult.modifiedInput) {
        await respond({ type: 'pre_tool_use_response', requestId, action: 'modify', input: checkResult.modifiedInput });
      } else {
        await respond({ type: 'pre_tool_use_response', requestId, action: 'allow' });
      }
      return;
    }

    const permRequestId = `pi-perm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.debug(`PreToolUse: Prompting user for ${effectiveToolName} - ${checkResult.description}`);

    const command = checkResult.command ?? '';
    const baseCommand = checkResult.promptType === 'bash'
      ? this.permissionManager.getBaseCommand(command)
      : effectiveToolName;

    // Wait for user response via pendingPermissions
    const permissionPromise = new Promise<boolean>((resolve) => {
      this.pendingPermissions.set(permRequestId, {
        resolve,
        toolName: effectiveToolName,
        promptType: checkResult.promptType,
        folderKeys: checkResult.folderKeys,
        command,
        baseCommand,
        grant: checkResult.grant,
        rememberKey: checkResult.rememberKey,
      });
    });

    // POO-356: the Ask dialog shows the REAL inner tool name + input for a
    // use_tool dispatch — the user must approve what actually executes.
    this.onPermissionRequest({
      requestId: permRequestId,
      toolName: effectiveToolName,
      command: checkResult.command,
      description: checkResult.description,
      type: checkResult.promptType,
      appName: checkResult.appName,
      reason: checkResult.reason,
      impact: checkResult.impact,
      requiresSystemPrompt: checkResult.requiresSystemPrompt,
      rememberForMinutes: checkResult.rememberForMinutes,
      commandHash: checkResult.commandHash,
      approvalTtlSeconds: checkResult.approvalTtlSeconds,
      folderKeys: checkResult.folderKeys,
      folderPaths: checkResult.folderPaths,
      subject: checkResult.subject,
      grant: checkResult.grant,
      // POO-425 (rule 14): BOTH backends derive the presentation metadata
      // from the same grant — the UI promises exactly what respond honors.
      canRememberForSession: checkResult.grant?.session === true,
    });

    const allowed = await permissionPromise;
    this.pendingPermissions.delete(permRequestId);

    if (!allowed) {
      // POO-425 review L9: when the SM's second line of defense resolves
      // this card as denied because the session turned unattended
      // mid-flight, the model must get the rule-12 unattended guidance —
      // not 「User did not allow this」 for a card nobody ever saw.
      await respond({
        type: 'pre_tool_use_response',
        requestId,
        action: 'block',
        reason: permissionDenialReason(checkResult, this.allowLocalFolderAsking, denyReason),
      });
      return;
    }

    if (effectiveToolName === 'Bash' && checkResult.command) {
      this.noteBashCommandForScopeGuard(checkResult.command);
    }

    if (checkResult.modifiedInput) {
      await respond({ type: 'pre_tool_use_response', requestId, action: 'modify', input: checkResult.modifiedInput });
    } else {
      await respond({ type: 'pre_tool_use_response', requestId, action: 'allow' });
    }
  }

  /**
   * Handle a tool_execute_request from the subprocess.
   * Routes proxy tool calls (MCP, API, session) to the appropriate handler.
   *
   * The subprocess expects responses in the format:
   *   { content: string; isError: boolean }
   */
  private async handleToolExecuteRequest(request: {
    requestId: string;
    canonicalTurnId?: string;
    toolName: string;
    args: Record<string, unknown>;
    toolCallId?: string;
  }): Promise<void> {
    if (this.managedFileOnly) {
      this.send({ type: 'tool_execute_response', requestId: request.requestId, result: { content: MANAGED_TOOL_UNSUPPORTED, isError: true } });
      return;
    }
    // POO-356 Plan A Step 3a — use_tool dispatcher entry: unwrap the envelope
    // and dispatch into the INNER tool's own execution path. Handled in its
    // own branch because the dispatcher NEVER mutates the request header: the
    // response must not carry activeSessionTools and the inner tool must not
    // be promoted into the loaded set (both differ from the direct-call path).
    if (request.toolName === USE_TOOL_TOOL_NAME_PREFIXED) {
      await this.handleUseToolExecuteRequest(request);
      return;
    }
    const denied = await this.checkCanonicalSkillUse(request.toolName, request.args, request.canonicalTurnId ?? null);
    if (denied) { this.send({ type: 'tool_execute_response', requestId: request.requestId, result: { content: denied, isError: true } }); return; }
    // Prerequisite check: block source tools until guide.md is read
    const prereqResult = this.prerequisiteManager.checkPrerequisites(request.toolName);
    if (!prereqResult.allowed) {
      this.send({
        type: 'tool_execute_response',
        requestId: request.requestId,
        result: { content: prereqResult.blockReason!, isError: true },
      });
      return;
    }

    // POO-349 U2b: per-request on-demand activation collector. Two parallel
    // tool_execute_requests each get their own collector, so each
    // tool_execute_response atomically carries ITS OWN newly-activated tools.
    // POO-357 Step 3b: dispatcher mode NEVER mutates the request header — no
    // collector is mounted, so `tool_execute_response` never carries
    // `activeSessionTools` (neither for load_tools — whose inline delivery
    // never activates anyway — nor for any direct call).
    const onDemandActive = this.isOnDemandContextActive();
    const onDemandCollector: OnDemandActivationCollector | undefined =
      onDemandActive && !this.isUseToolDispatcherActive()
        ? { newlyActivated: [] }
        : undefined;

    const buildResponse = (result: { content: string; isError: boolean }) => ({
      type: 'tool_execute_response' as const,
      requestId: request.requestId,
      result,
      // Only attach when this request actually loaded something, and only
      // while the on-demand flow is active — otherwise the field is absent
      // entirely (the subprocess treats absent as "no registry change").
      ...(onDemandCollector && onDemandCollector.newlyActivated.length > 0
        ? { activeSessionTools: [...onDemandCollector.newlyActivated] }
        : {}),
    });

    try {
      const result = await this.routeToolCall(request.toolName, request.args, onDemandCollector, { toolCallId: request.toolCallId, canonicalTurnId: request.canonicalTurnId });
      this.send(buildResponse(result));
    } catch (error) {
      this.send(buildResponse({
        content: error instanceof Error ? error.message : String(error),
        isError: true,
      }));
    }
  }

  /**
   * POO-356 Plan A Step 3a — execute a `mcp__session__use_tool` dispatch.
   *
   * Gate: the entry is armed only when {@link isUseToolDispatcherActive} is
   * true (its own fail-closed switch — a native on-demand session NEVER arms
   * it) AND the current registration source (`buildSessionToolDefs()` — the
   * same list `sendSessionToolRegistration` sends) advertises use_tool. Both
   * conditions read LIVE state, so a mid-session flip that re-registers also
   * disarms this path (fail closed).
   *
   * Pipeline: unwrap ({ name, arguments }) → ELIGIBILITY re-check of the
   * inner tool against this turn's eligible session tool set (POO-356 review:
   * BEFORE any Zod parsing — a disabled tool gets an unavailable error and its
   * JSON Schema is never leaked through the self-healing retry text) →
   * re-check canonical-skill use and prerequisites against the INNER tool →
   * Zod-validate the inner args (failure returns the self-healing retry text
   * with the compact JSON schema and does NOT execute) → route into the
   * existing `executeSessionTool(bare, args)` path so every capability gate
   * (allowRenderUi / allowGenerateApp / allowProjectContext / browser toggle /
   * developer-feedback flag / host availability) and backend branch
   * (call_llm / spawn_session / browser / host / registry handler) is reused
   * verbatim — with self-heal header promotion suppressed, because a
   * dispatched call must never rewrite the header.
   *
   * The tool_execute_response NEVER carries `activeSessionTools`: dispatcher
   * mode does not mutate the header.
   */
  private async handleUseToolExecuteRequest(request: {
    requestId: string;
    canonicalTurnId?: string;
    toolName: string;
    args: Record<string, unknown>;
    toolCallId?: string;
  }): Promise<void> {
    const respond = (result: { content: string; isError: boolean }): void => {
      this.send({
        type: 'tool_execute_response',
        requestId: request.requestId,
        result,
        // Deliberately NO activeSessionTools field — the dispatcher never
        // mutates the request header.
      });
    };

    // POO-356 review: one live eligible-defs snapshot drives BOTH the use_tool
    // arming check and the inner-tool eligibility check below (and the Zod
    // retry block) — the same list sendSessionToolRegistration sends.
    const eligibleDefs = this.buildSessionToolDefs();
    const useToolArmed = this.isUseToolDispatcherActive()
      && eligibleDefs.some(def => def.name === USE_TOOL_TOOL_NAME_PREFIXED);
    if (!useToolArmed) {
      respond({
        content: '[ERROR] mcp__session__use_tool is not available in this session: the tool dispatcher is not active. Use the tools already listed in your toolset instead.',
        isError: true,
      });
      return;
    }

    const unwrapped = unwrapUseToolInvocation(request.args, bare => SESSION_TOOL_NAMES.has(bare));
    if (!unwrapped.ok) {
      respond({ content: `[ERROR] ${unwrapped.message}`, isError: true });
      return;
    }

    const innerBareName = unwrapped.bareName;
    const innerCanonicalName = `${SESSION_TOOL_NAME_PREFIX}${innerBareName}`;

    // POO-356 review — defense-in-depth ELIGIBILITY gate, checked BEFORE any
    // Zod parsing: the unwrapped target must be present in THIS turn's
    // eligible session tool set. A tool hidden by any capability/feature gate
    // (allowRenderUi, allowGenerateApp, allowProjectContext, the browser
    // toggle, FEATURE_FLAGS.developerFeedback, host-tool availability) is
    // rejected here with an unavailable error — the schema is never parsed,
    // executed, or leaked through the self-healing retry text.
    if (!eligibleDefs.some(def => def.name === innerCanonicalName)) {
      respond({
        content: `[ERROR] "${innerBareName}" is not available in this session this turn. Check the exact names in the <tool_catalog> block.`,
        isError: true,
      });
      return;
    }

    // Re-check the INNER tool's authorization (the outer envelope passed the
    // subprocess-side pre-tool-use pipeline; the substituted inner name was
    // checked there too when it went through handlePreToolUseRequest — this
    // host-side re-check is the same defense-in-depth the direct path has).
    const denied = await this.checkCanonicalSkillUse(innerCanonicalName, unwrapped.args, request.canonicalTurnId ?? null);
    if (denied) { respond({ content: denied, isError: true }); return; }
    const prereqResult = this.prerequisiteManager.checkPrerequisites(innerCanonicalName);
    if (!prereqResult.allowed) {
      respond({ content: prereqResult.blockReason!, isError: true });
      return;
    }

    // Zod self-healing gate: validate the inner args against the canonical
    // schema BEFORE executing, and on failure return the retry hint with the
    // tool's compact JSON schema (spike format) WITHOUT executing anything.
    // POO-361: undeclared Polo AI UI-metadata keys (both spellings) are
    // stripped from the ROOT level first — the dispatched call goes through
    // the same tolerance as the direct path; a declared key is business data
    // and survives (rule 02). Execution below uses the CLEANED args so the
    // metadata never reaches the tool handler.
    const registryDef = SESSION_TOOL_REGISTRY.get(innerBareName);
    const dispatchedArgs = registryDef && registryDef.inputSchema
      ? stripUndeclaredPoloAiMetadata(
          unwrapped.args ?? {},
          sessionToolDeclaredKeys(registryDef.inputSchema),
        )
      : unwrapped.args;
    if (registryDef && registryDef.inputSchema) {
      const check = registryDef.inputSchema.safeParse(dispatchedArgs);
      if (!check.success) {
        // POO-590: the use_tool dispatch parameter-Zod-gate rejection is the
        // ONE 'invalid_request' outcome source (plan §口径 — direct-call
        // validation happens inside the Pi worker and is not host-observable,
        // so it is out of this card's scope). Counted as a call attempt for
        // the inner tool that never executed; the retry hint below is
        // unchanged and no 'call'/'error' event is recorded for this attempt.
        this.recordToolUsage({ kind: 'call', tool: innerBareName, outcome: 'invalid_request' });
        const zodMessage = check.error.issues.map(i => `${i.path.map(String).join('.') || 'args'}: ${i.message}`).join('; ');
        // Same live snapshot as the eligibility gate above — the tool passed
        // it, so the def (description + wire schema) is present here.
        const proxyDef = eligibleDefs.find(def => def.name === innerCanonicalName);
        const schemaBlock = proxyDef
          ? formatInlineToolSchemaEntry(innerBareName, proxyDef.description, proxyDef.inputSchema)
          : `Invoke again via mcp__session__use_tool with corrected arguments for "${innerBareName}".`;
        respond({
          content: `[ERROR] Schema validation failed for ${innerBareName}: ${zodMessage}\n\nRetry with mcp__session__use_tool({"name":"${innerBareName}","arguments":{...}}) matching this schema:\n\n${schemaBlock}`,
          isError: true,
        });
        return;
      }
    }

    try {
      // Route into the EXISTING session-tool execution path so every
      // capability gate and backend branch is reused verbatim. Header
      // promotion is suppressed: a dispatched call is one-shot — it must not
      // add the tool to the loaded set (the header is the dispatcher's to
      // mutate, never a use_tool call's).
      // POO-533（smoke-1 阻塞 2）：派发的内层调用（如经 dispatcher 的
      // delegate）必须透传 toolCallId/canonicalTurnId——delegate 分支用它们
      // 作为 run 的 parentToolUseId/turnId；丢失会导致子活动 parentToolUseId
      // 为空、无法嵌套到父行（真机 run3 实证）。
      const result = await this.executeSessionTool(innerBareName, dispatchedArgs, undefined, {
        suppressSelfHealPromotion: true,
        toolCallId: request.toolCallId,
        canonicalTurnId: request.canonicalTurnId,
      });
      respond(result);
    } catch (error) {
      respond({
        content: error instanceof Error ? error.message : String(error),
        isError: true,
      });
    }
  }

  /**
   * Route a proxy tool call to the appropriate handler based on tool name.
   *
   * - Session tools (SubmitPlan, config_validate, etc.) -> session-tools-core handlers
   * - call_llm -> preExecuteCallLlm (BaseAgent)
   * - mcp__* tools -> MCP server proxy (TODO)
   * - api_* tools -> API source proxy (TODO)
   *
   * Returns { content: string; isError: boolean } matching subprocess protocol.
   */
  private async routeToolCall(
    toolName: string,
    args: Record<string, unknown>,
    onDemandCollector?: OnDemandActivationCollector,
    ids?: { toolCallId?: string; canonicalTurnId?: string },
  ): Promise<{ content: string; isError: boolean }> {
    if (this.managedFileOnly) return { content: MANAGED_TOOL_UNSUPPORTED, isError: true };
    // Session-scoped tools — strip mcp__session__ prefix added by the Pi SDK
    // registration (tools are registered as mcp__session__SubmitPlan, etc.)
    const strippedName = toolName.startsWith('mcp__session__')
      ? toolName.slice('mcp__session__'.length)
      : toolName;

    if (SESSION_TOOL_NAMES.has(strippedName)) {
      return this.executeSessionTool(strippedName, args, onDemandCollector, { toolCallId: ids?.toolCallId, canonicalTurnId: ids?.canonicalTurnId });
    }

    // MCP source tools — route through centralized pool
    if (this.mcpPool?.isProxyTool(toolName)) {
      return this.mcpPool.callTool(toolName, args);
    }

    // Unknown tool
    return {
      content: `Unknown proxy tool: ${toolName}`,
      isError: true,
    };
  }

  /**
   * Get or create a SessionToolContext for executing session-scoped tools.
   * Cached per agent instance since the workspace/session don't change.
   */
  private getSessionToolContext(): SessionToolContext {
    if (this._sessionToolContext) return this._sessionToolContext;

    const sessionId = this.config.session?.id || '';
    const workspacePath = this.config.workspace.rootPath;
    const workspaceId = this.config.workspace.id;

    this._sessionToolContext = createClaudeContext({
      sessionId,
      workspacePath,
      workspaceId,
      sessionStorage: this.sessionStorage,
      workingDirectory: this.workingDirectory,
      // POO-205 C5-fix (§5 X7): session-scoped tools (generate_app's canvas
      // writes, plan/data folders) must land in the session's ACTUAL store
      // directory, not the workspace-root layout — project sessions'
      // genui-apps artifacts were being written beside a session.jsonl that
      // no longer exists there, so the publish twin gate could not find them.
      sessionDir: this.resolveSessionDir(),
      // Tool-call-time generation reader:
      // the handler invokes this SYNCHRONOUSLY at initiation and binds the
      // returned value immutably into the callback chain. The ctx itself is
      // cached across turns — the reader always reflects the CURRENT turn,
      // which is correct because the read happens at initiation of THAT
      // turn's tool call.
      getTurnGeneration: () => this.sessionTurnGeneration,
      // POO-196: the facade is resolved AT TOOL-CALL TIME from the
      // host-injected factory (BaseAgent.getProjectContext) — never cached on
      // the ctx, so a session that leaves the project fence stops resolving
      // immediately. Null factory = the handlers fail closed.
      getProjectContext: () => this.getProjectContext?.() ?? null,
      // POO-486 U2: same live factory forward for the connector facade —
      // resolved at tool-call time, never cached.
      getConnectorTools: () => this.getConnectorTools?.() ?? null,
      // POO-667 C0 (C7-D1): same live factory forward for the capability
      // facade — the 13 capability handlers read it AT TOOL-CALL TIME.
      getCapabilityTools: () => this.getCapabilityTools?.() ?? null,
      // POO-450 (U6): same live factory forward for the file-edit facade —
      // resolved at tool-call time, never cached.
      getFileEditAt: () => this.getFileEditAt?.() ?? null,
      // POO-260 U-C6: same live factory forward for the personal-memory
      // channel facade — resolved at tool-call time, never cached.
      getPersonalMemoryChannel: () => this.getPersonalMemoryChannel?.() ?? null,
      // POO-361 (rule 05): a rejected session-tool call lands in the
      // diagnostic log (and from there in the feedback diag-tail and the
      // polo-admin client-error mirror). `this._model` is the RUNTIME model —
      // BaseAgent keeps it current across model-change events — not the
      // constructor snapshot (`config.model` was only the initial value).
      onArgsRejected: (info) => reportSessionToolArgsRejected(info, { model: this._model }),
      onPlanSubmitted: (planPath: string) => {
        setLastPlanFilePath(sessionId, planPath);
        // POO-565 U5: forward the outcome — the SubmitPlan handler awaits it.
        return this.onPlanSubmitted?.(planPath);
      },
      // POO-565 U8 (Q22): forward the plan-mode confirmation to the host
      // state machine (the POO-566 tool awaits its resolution through this).
      onPlanModeRequested: async (request) => {
        this.onDebug?.(`[PiAgent] onPlanModeRequested received: ${request.reason}`);
        if (!this.onPlanModeRequested) return { outcome: 'declined' as const };
        return await this.onPlanModeRequested(request);
      },
      onAuthRequest: (request: unknown) => {
        this.onAuthRequest?.(request as any);
      },
      onQuestionRequested: (questions, generationAtRequest) => {
        this.onDebug?.(`[PiAgent] onQuestionRequested received: ${questions.length} question(s)`);
        // FORWARD the immutable handler snapshot — never re-read the field.
        return this.onQuestionRequested?.(questions, generationAtRequest);
      },
      // POO-331 S3: forward the app-decision handoff with the same immutable
      // snapshot discipline as onQuestionRequested.
      onAppDecisionRequested: (decision, generationAtRequest) => {
        this.onDebug?.(`[PiAgent] onAppDecisionRequested received: ${decision.kind}`);
        return this.onAppDecisionRequested?.(decision, generationAtRequest);
      },
      onGoalUpdateReport: (report, generationAtRequest) => {
        this.onDebug?.(`[PiAgent] onGoalUpdateReport received: ${report.kind}`);
        // FORWARD the immutable handler snapshot — never re-read the field.
        return this.onGoalUpdateReport?.(report, generationAtRequest);
      },
    });

    // Attach session self-management bindings (lazy getters from callback registry)
    attachSessionSelfManagementBindings(this._sessionToolContext, sessionId);

    return this._sessionToolContext;
  }

  /**
   * POO-590 call counter — the ONE convergence point of registry handlers and
   * backend-executed session tools: direct calls, use_tool INNER dispatches
   * (counted by the INNER tool name) and delegate proxy tools all enter
   * {@link runSessionToolExecution} through here. `outcome` mirrors exactly
   * what the host returns to the subprocess: 'ok' on success, 'error' on a
   * host-visible failure. Anything that never reaches this entry (permission
   * interception, argument truncation, host-side pre-rejection, use_tool
   * envelope unwrap failures) is not counted; the use_tool parameter-Zod-gate
   * rejection records outcome 'invalid_request' at its own site.
   */
  private async executeSessionTool(
    toolName: string,
    args: Record<string, unknown>,
    onDemandCollector?: OnDemandActivationCollector,
    options?: { suppressSelfHealPromotion?: boolean; toolCallId?: string; canonicalTurnId?: string },
  ): Promise<{ content: string; isError: boolean }> {
    try {
      const result = await this.runSessionToolExecution(toolName, args, onDemandCollector, options);
      this.recordToolUsage({ kind: 'call', tool: toolName, outcome: result.isError ? 'error' : 'ok' });
      return result;
    } catch (error) {
      // The inner body converts its own errors into error RESULTS; a throw
      // escaping it is a host-visible failure — counted, then rethrown
      // unchanged.
      this.recordToolUsage({ kind: 'call', tool: toolName, outcome: 'error' });
      throw error;
    }
  }

  /**
   * Execute a session-scoped tool by name.
   * Uses the canonical registry from @polo-ai/session-tools-core.
   *
   * `options.suppressSelfHealPromotion` (POO-356 Step 3a): set by the use_tool
   * dispatcher path — a DISPATCHED call must never promote the inner tool into
   * the loaded header set (the dispatcher keeps `body.tools` fixed; only the
   * model's DIRECT calls self-heal into the header).
   */
  private async runSessionToolExecution(
    toolName: string,
    args: Record<string, unknown>,
    onDemandCollector?: OnDemandActivationCollector,
    options?: { suppressSelfHealPromotion?: boolean; toolCallId?: string; canonicalTurnId?: string },
  ): Promise<{ content: string; isError: boolean }> {
    try {
      // Server-side capability re-check (defense in depth): the subprocess
      // tool list is advisory — this gate enforces the per-turn invocation
      // source even if a stale registration still advertises the tool.
      if (toolName === 'request_user_input' && !this.allowRequestUserInput) {
        return {
          content: 'request_user_input is not available in this session. Ask the user your question as plain text instead.',
          isError: true,
        };
      }
      // POO-566 D4: request_plan_mode exists only on desktop attended turns
      // of plan-capable sessions — a stale subprocess registration (or a
      // use_tool dispatch) must never reach the host's confirmation state
      // machine from an unattended entry or an unsupported backend.
      if (toolName === REQUEST_PLAN_MODE_TOOL_NAME && !this.allowPlanModeRequest) {
        return {
          content: 'request_plan_mode is not available in this session. Continue with the task under the current permission settings.',
          isError: true,
        };
      }
      if (toolName === 'render_ui' && !this.allowRenderUi) {
        return {
          content: 'render_ui is not available in this session. Present the same information as markdown or a datatable block instead.',
          isError: true,
        };
      }
      if (toolName === 'generate_app' && !this.allowGenerateApp) {
        return {
          content: 'generate_app is not available in this session. Present the same result as markdown, a datatable block, or a render_ui card instead.',
          isError: true,
        };
      }
      // P1-3: canvas app data iteration shares generate_app's gate — a
      // session without canvas apps has nothing to update data for.
      if (toolName === 'update_app_data' && !this.allowGenerateApp) {
        return {
          content: 'update_app_data is not available in this session. Create a canvas app with generate_app first, or present the data as markdown, a datatable block, or a render_ui card instead.',
          isError: true,
        };
      }
      // POO-450 (U6): the file-editor tools exist only on a turn the session
      // layer armed — a stale subprocess registration must not let an
      // unarmed turn (safe mode, no named file) reach the facade. The facade
      // re-judges the named-file grant per call regardless.
      if ((toolName === 'edit_file_at' || toolName === 'open_file_in_sidebar') && !this.allowFileEditAt) {
        return {
          content: 'edit_file_at / open_file_in_sidebar are not available in this turn. File editing only exists on a turn where the user pointed at a file in the sidebar.',
          isError: true,
        };
      }
      // POO-134: goal_update only exists on turns that belong to the active
      // Goal — a stale registration must never let a chat turn mutate Goal
      // state.
      if (toolName === GOAL_UPDATE_TOOL_NAME && !this.allowGoalUpdate) {
        return {
          content: 'goal_update is not available in this session: there is no active goal on this turn. Summarize progress in plain text instead.',
          isError: true,
        };
      }
      // POO-196: project context tools only exist on turns whose session is
      // bound to the currently committed enterprise project — a stale
      // registration must never expose project files outside the fence.
      // POO-215: the distillation suggestion rides the same gate.
      // POO-253: propose_project_skill rides the same project-session gate.
      // POO-305: propose_project_prompt rides it too (CMD-06).
      // POO-331 S2: the name list collapsed into the ONE
      // PROJECT_CONTEXT_TOOL_NAMES constant exported by session-tools-core
      // (this file used to hardcode a second copy that had to be edited in
      // lockstep with tool-defs.ts).
      if (PROJECT_CONTEXT_TOOL_NAME_SET.has(toolName) && !this.allowProjectContext) {
        return {
          content: '当前会话不在项目共享范围内',
          isError: true,
        };
      }
      // POO-486 P1-4: connector tools exist ONLY on turns whose session's
      // space has THEIR OWN family connected — a stale registration (or a
      // use_tool dispatch) must never reach the handler when that family's
      // gate is off. Each message names the family the invoked tool belongs
      // to (飞书 / 钉钉 / 企业微信).
      if (CONNECTOR_FEISHU_TOOL_NAME_SET.has(toolName) && !this.allowFeishuConnectorTools) {
        return {
          content: '当前会话的空间还没有连接飞书。你可以在连接器页面点击飞书卡片完成连接，连接后再试一次。',
          isError: true,
        };
      }
      if (CONNECTOR_DINGTALK_TOOL_NAME_SET.has(toolName) && !this.allowDingtalkConnectorTools) {
        return {
          content: '当前会话的空间还没有连接钉钉。你可以在连接器页面点击钉钉卡片完成连接，连接后再试一次。',
          isError: true,
        };
      }
      if (CONNECTOR_WECOM_TOOL_NAME_SET.has(toolName) && !this.allowWecomConnectorTools) {
        return {
          content: '当前会话的空间还没有连接企业微信。你可以在连接器页面点击企业微信卡片完成连接，连接后再试一次。',
          isError: true,
        };
      }
      // POO-667 C0: the 13 capability tools exist ONLY on a turn the session
      // layer armed (desktop main-session turns bound to the current space,
      // or PAIRED headless turns) — a stale subprocess registration (or a
      // use_tool dispatch) must never reach the facade on any other turn.
      // The facade re-judges authorization per call regardless (plan mode,
      // pair revoked mid-turn → fail closed there).
      if (CAPABILITY_TOOL_NAME_SET.has(toolName) && !this.allowPoloCapabilities) {
        return {
          content: '这个回合没有开启 Polo 能力工具。能力工具只在绑定当前空间的主会话回合（或配对后的 headless 回合）可用；请回到主会话再试，或直接在 Polo 界面完成该操作。',
          isError: true,
        };
      }
      // POO-356 review: the developer-feedback tool rides the build-time
      // FEATURE_FLAGS.developerFeedback gate — getSessionToolProxyDefs only
      // advertises it when the flag is on. This runtime mirror keeps a stale
      // registration (or a use_tool dispatch) from reaching the handler when
      // the flag is off.
      if (toolName === 'send_developer_feedback' && !FEATURE_FLAGS.developerFeedback) {
        return {
          content: 'send_developer_feedback is disabled.',
          isError: true,
        };
      }

      // POO-349 U2b (review item 1): the per-request on-demand state is
      // resolved BEFORE every execution branch — backend-executed tools
      // (call_llm / spawn_session / host tools / browser_tool) go through the
      // SAME CTX-05 self-healing helper as registry tools, instead of
      // early-returning around it. The capability-gate early rejects above
      // are deliberately excluded: an ineligible tool never promotes.
      // POO-356 Step 3a: a use_tool DISPATCH passes
      // suppressSelfHealPromotion — eligibleNames stays null so the promotion
      // helper below is a guaranteed no-op (a dispatched call never rewrites
      // the header).
      // POO-357 Step 3b: dispatcher mode never promotes either — the header is
      // the dispatcher's to keep frozen, so even a DIRECT successful call
      // (stale registration) must not grow the loaded set.
      const onDemandActive = this.isOnDemandContextActive();
      const eligibleNames = onDemandActive
        && !this.isUseToolDispatcherActive()
        && !options?.suppressSelfHealPromotion
        ? this.currentEligibleSessionToolNames()
        : null;

      // call_llm uses the shared pre-execution pipeline from BaseAgent.
      // POO-533（审查高 9）：至少一档已配置时并入换脑底座——无手的一次性
      // 干净脑子。主进程先做档位解析把具体型号填进 request.model 并带
      // strictModel（worker 不回退、如实报型号）；两档都没配（或旗标未
      // 武装）时保持旧行为（miniModel 快模型），描述补丁同条件回退（M10）。
      if (toolName === 'call_llm') {
        try {
          const result = await this.preExecuteCallLlm(args, {
            resolveTierModel: this.allowDelegate
              ? (request) => this.resolveDelegateTierModelForCallLlm(request)
              : undefined,
          });
          const callLlmResult = { content: result.text || '(Model returned empty response)', isError: false };
          this.maybePromoteSelfHealedSessionTool(toolName, callLlmResult, eligibleNames, onDemandCollector);
          return callLlmResult;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: `call_llm failed: ${msg}`, isError: true };
        }
      }

      // POO-533: delegate — the main-process coordinator (stamped on this
      // agent by the session layer) resolves the tier, runs the brain and
      // settles. Fail closed: an unarmed turn (or a backend without the
      // coordinator) answers with plain words instead of reaching any
      // execution path.
      if (toolName === DELEGATE_TOOL_NAME) {
        if (!this.allowDelegate || !this.runDelegate) {
          return {
            content: 'delegate is not available in this session. Do the work yourself instead of delegating.',
            isError: true,
          };
        }
        try {
          const result = await this.runDelegate(args, {
            sessionId: this._sessionId,
            turnId: options?.canonicalTurnId ?? this.getCanonicalTurnId() ?? '',
            parentToolUseId: options?.toolCallId ?? '',
            permissionMode: this.permissionManager.getPermissionMode(),
            // POO-565: the plan overlay pins delegate capability to 'read'.
            planMode: getPlanMode(this._sessionId),
          });
          // The structured return is the tool content (JSON) — the main agent
          // reads status/progress/conclusion/evidence from it. RC-04/RC-05:
          // it carries no model, cost, or token fields by contract.
          const delegateResult = { content: JSON.stringify(result), isError: false };
          this.maybePromoteSelfHealedSessionTool(toolName, delegateResult, eligibleNames, onDemandCollector);
          return delegateResult;
        } catch (error) {
          // H7: a delegate failure NEVER rides the generic error channel —
          // it lands here as an ordinary tool error result for this call only.
          const msg = error instanceof Error ? error.message : String(error);
          return { content: `delegate failed: ${msg}`, isError: true };
        }
      }

      // spawn_session uses the shared pre-execution pipeline from BaseAgent
      if (toolName === 'spawn_session') {
        try {
          const result = await this.preExecuteSpawnSession(args);
          const spawnResult = { content: JSON.stringify(result, null, 2), isError: false };
          this.maybePromoteSelfHealedSessionTool(toolName, spawnResult, eligibleNames, onDemandCollector);
          return spawnResult;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return { content: `spawn_session failed: ${msg}`, isError: true };
        }
      }

      // POO-286: main-assistant host tools (polo_image_generate /
      // polo_image_batch / polo_publish_airdrop) execute in the desktop host
      // through the session's executeHostTool callback — single shared entry
      // with the Claude adapter (plan D2). Fails closed with an explicit
      // "not available" text when the executor/callback is missing; the tools
      // are only advertised when assistantHostToolsAvailable() is true.
      if (isAssistantHostToolName(toolName)) {
        const hostResult = await executeAssistantHostTool(this._sessionId, toolName, args);
        this.maybePromoteSelfHealedSessionTool(toolName, hostResult, eligibleNames, onDemandCollector);
        return hostResult;
      }

      // browser_tool — single CLI-like tool for all browser actions
      if (toolName === 'browser_tool') {
        // POO-356 review: defense in depth — buildSessionToolDefs hides
        // browser_tool when the user disabled the built-in browser tool, and
        // this runtime mirror keeps a stale registration (or a use_tool
        // dispatch) from reaching the browser runtime anyway.
        if (!getBrowserToolEnabled()) {
          return { content: 'browser_tool is disabled in settings.', isError: true };
        }
        const callbacks = getSessionScopedToolCallbacks(this._sessionId);
        const browserFns = callbacks?.browserPaneFns;
        if (!browserFns) {
          return { content: 'Browser window controls are not available. This tool requires the desktop app.', isError: true };
        }

        try {
          const result = await executeBrowserToolCommand({
            command: (args.command as string | string[]) ?? '',
            fns: browserFns,
            sessionId: this._sessionId,
            getFastDecider: () => callbacks?.browserFastDecider,
            // POO-286 U6: `screenshot --save` persists through the session's
            // saveSessionFile callback (session working directory, strict path
            // boundary). A failed save rejects the whole command — no fallback
            // write location. When the callback is absent (no working
            // directory), the runtime fails with an explicit error text.
            saveScreenshot: callbacks?.saveSessionFile
              ? async (rawPath, image) => {
                const saved = await callbacks.saveSessionFile!(
                  rawPath,
                  new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength),
                );
                if (!saved.ok) throw new Error(saved.message);
                return { path: saved.path, absolutePath: saved.absolutePath, bytes: saved.bytes };
              }
              : undefined,
            // POO-286 review R3: the SAME boundary pre-resolves the save path
            // BEFORE the capture, so `--save ../escape.png` fails with the
            // boundary error instead of a misleading capture failure.
            resolveSavePath: callbacks?.resolveSavePath,
          });

          let content = result.output;
          if (result.saved) {
            // POO-286 U6: --save already wrote the PNG into the session
            // working directory; point the preview fence at the saved file
            // instead of spilling a copy into the session store's downloads/.
            content += formatScreenshotSavedPreview(result.saved);
          } else if (result.image) {
            // POO-205 C5: screenshots spill into the session's ACTUAL store directory.
            const sessionPath = this.resolveSessionDir()
              ?? this.sessionStorage.getSessionPath(this.config.workspace.rootPath, this._sessionId);
            const imageBuffer = Buffer.from(result.image.data, 'base64');
            const ext = result.image.mimeType === 'image/jpeg' ? 'jpg' : 'png';
            const saved = saveBinaryResponse(sessionPath, `browser-screenshot.${ext}`, imageBuffer, result.image.mimeType);

            if (saved.type === 'file_download') {
              content += [
                '',
                `Saved screenshot: ${saved.path}`,
                '',
                '```image-preview',
                JSON.stringify({
                  src: saved.path,
                  title: 'Browser Screenshot',
                }, null, 2),
                '```',
              ].join('\n');
            } else {
              content += `\n\n[Screenshot captured (${Math.round(result.image.sizeBytes / 1024)}KB ${result.image.mimeType}) but failed to save: ${saved.error}]`;
            }
          }

          const browserResult = { content, isError: false };
          this.maybePromoteSelfHealedSessionTool(toolName, browserResult, eligibleNames, onDemandCollector);
          return browserResult;
        } catch (error) {
          // Branch on `err.code` (string), not `instanceof CodedError` — the
          // transport reconstructs a plain Error on the receiving side, so
          // class identity is lost across the wire.
          const rawCode = (error as { code?: unknown } | null)?.code;
          const code = typeof rawCode === 'string' ? rawCode : '';
          const msg = error instanceof Error ? error.message : String(error);
          const friendly = mapBrowserToolErrorCode(code) ?? msg;
          return { content: friendly, isError: true };
        }
      }

      // POO-498 (PA-CHAT): the project automations tools — backend-executed
      // via the shared handlers with the facade the context resolves at call
      // time (SessionManager-stamped; null fails closed with plain words).
      if (isProjectAutomationsToolName(toolName)) {
        const automationsCtx = this.getSessionToolContext();
        const automationsHandler = toolName === 'automations_create'
          ? handleAutomationsCreate
          : toolName === 'automations_update'
            ? handleAutomationsUpdate
            : handleAutomationsSetEnabled;
        const automationsResult: SessionToolResult = await automationsHandler(automationsCtx, args as never);
        this.maybePromoteSelfHealedSessionTool(toolName, automationsResult, eligibleNames, onDemandCollector);
        const automationsText = automationsResult.content.map(c => c.text).join('\n');
        return { content: automationsText, isError: !!automationsResult.isError };
      }

      const cachedCtx = this.getSessionToolContext();

      // POO-349 U2b: only the on-demand flow mounts `onDemandTools` — and it
      // is mounted as a REQUEST-LOCAL wrapper (see wrapContextForOnDemand) so
      // parallel tool_execute_requests never share activation state. The
      // cached base context stays untouched.
      const executionCtx = onDemandActive
        ? this.wrapContextForOnDemand(cachedCtx, onDemandCollector)
        : cachedCtx;

      const def = SESSION_TOOL_REGISTRY.get(toolName);
      if (!def) {
        return { content: `Unknown session tool: ${toolName}`, isError: true };
      }
      if (!def.handler) {
        return {
          content: `Session tool '${toolName}' is backend-executed (${def.executionMode}) but has no PiAgent adapter implementation.`,
          isError: true,
        };
      }

      const result: SessionToolResult = await def.handler(executionCtx, args);

      // POO-349 U2b CTX-05 self-healing — the shared helper, same contract
      // for every execution branch (review item 1). Resident tools
      // (load_tools / request_user_input) are excluded inside the helper.
      this.maybePromoteSelfHealedSessionTool(toolName, result, eligibleNames, onDemandCollector);

      // Convert ToolResult to subprocess response format
      const text = result.content.map(c => c.text).join('\n');
      return { content: text, isError: !!result.isError };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.debug(`Session tool ${toolName} failed: ${msg}`);
      return { content: `Session tool error: ${msg}`, isError: true };
    }
  }


  /**
   * Handle mini_completion_result from subprocess.
   */
  private handleMiniCompletionResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const text = msg.text as string | null;
    const pending = this.pendingMiniCompletions.get(id);
    if (pending) {
      this.pendingMiniCompletions.delete(id);
      pending.resolve(text);
    }
  }

  /**
   * Handle ensure_session_ready_result from subprocess.
   */
  private handleEnsureSessionReadyResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const sessionId = (msg.sessionId as string | null) ?? null;
    const pending = this.pendingEnsureSessionReady.get(id);
    if (!pending) return;

    this.pendingEnsureSessionReady.delete(id);
    if (sessionId && this.piSessionId !== sessionId) {
      this.piSessionId = sessionId;
      this.config.onSdkSessionIdUpdate?.(sessionId);
    }
    pending.resolve(sessionId);
  }

  /**
   * Handle compact_result from subprocess.
   */
  private handleCompactResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const success = Boolean(msg.success);
    const pending = this.pendingCompactions.get(id);
    if (!pending) return;

    this.pendingCompactions.delete(id);
    if (!success) {
      pending.reject(new Error(String(msg.errorMessage || 'Compaction failed')));
      return;
    }

    // POO-357 Step 3b: a manual /compact just succeeded — inline tool schemas
    // that rode the now-compacted messages are gone from the context, so the
    // emitted set resets (the delivered set survives and re-emits them on the
    // next dispatcher turn). Idempotent: the adapter's auto-compaction "Compacted"
    // info can clear the same set again.
    this.handleContextCompacted();

    const raw = msg.result as Record<string, unknown> | undefined;
    if (!raw) {
      pending.resolve(null);
      return;
    }

    pending.resolve({
      summary: String(raw.summary || ''),
      firstKeptEntryId: String(raw.firstKeptEntryId || ''),
      tokensBefore: Number(raw.tokensBefore || 0),
    });
  }

  /**
   * Handle update_runtime_config_result from subprocess.
   */
  private handleRuntimeConfigUpdateResult(msg: Record<string, unknown>): void {
    const id = msg.id as string;
    const success = Boolean(msg.success);
    const pending = this.pendingRuntimeConfigUpdates.get(id);
    if (!pending) return;

    this.pendingRuntimeConfigUpdates.delete(id);
    if (!success) {
      pending.reject(new Error(String(msg.errorMessage || 'Runtime config update failed')));
      return;
    }

    pending.resolve(Boolean(msg.updated ?? true));
  }

  /**
   * Handle subprocess exit.
   *
   * POO-247 review: the exiting child is passed in explicitly. Two guards:
   * 1. If `this.subprocess` points at a DIFFERENT (newer) child, this is a
   *    STALE child's delayed exit (killSubprocess → spawnSubprocess race) —
   *    ignore it entirely so it cannot clobber the new subprocess handle or
   *    interrupt the active turn.
   * 2. An intentional teardown (killSubprocess / killSubprocessGracefully)
   *    registers the child in `intentionallyKilledChildren` BEFORE sending
   *    SIGTERM — the handle may still be non-null at exit time (graceful
   *    teardown nulls it only after awaiting exit), so the WeakSet, not the
   *    handle, decides whether this death was self-inflicted.
   */
  private handleSubprocessExit(child: ChildProcess, code: number | null, signal: string | null): void {
    this.debug(`Pi subprocess exited: code=${code}, signal=${signal}`);

    // Guard 1: a stale child's exit must not touch the CURRENT subprocess.
    if (this.subprocess !== null && this.subprocess !== child) {
      this.debug('Ignoring stale subprocess exit — a newer subprocess is already active');
      return;
    }

    // Guard 2: intentional teardown (destroy/reconnect/dispose-for-restart) is
    // a planned death — never mark the runtime unhealthy or fail the turn.
    const intentionalTeardown = this.intentionallyKilledChildren.has(child);

    this.subprocess = null;
    this.readline = null;
    this.resetSubprocessErrorDedup();
    // POO-438 (review medium): settle a still-pending init handshake — an
    // exit during the handshake must fail `spawnSubprocess` (which then
    // cold-starts an adopted child or surfaces the error), never hang it.
    const handshakeExitReason = signal ? `signal ${signal}` : `code ${code}`;
    this.dropPendingSubprocessReady(`Pi subprocess exited (${handshakeExitReason}) before init completed`);
    this.unexpectedSubprocessExit = !intentionalTeardown;

    // If we were processing: a genuine mid-turn death ends the turn with a
    // typed session_worker_exited. An INTENTIONAL teardown (dispose/clearHistory/
    // reconnect/setWorkspace while a turn is active) must not surface a spurious
    // error — but the queue still completes so a parked drain() consumer ends
    // cleanly instead of hanging (the pre-POO-247 termination guarantee).
    if (this._isProcessing) {
      if (!intentionalTeardown) {
        const exitReason = signal ? `signal ${signal}` : `code ${code}`;
        // POO-247: the session's OWN worker died mid-turn — a local lifecycle
        // failure, not an upstream outage. Classify it honestly
        // (session_worker_exited) so the user's retry rebuilds the worker
        // instead of waiting out a "Service Error" that never resolves.
        this.eventQueue.enqueue({
          type: 'typed_error',
          error: sessionWorkerExitedError(`Pi subprocess exited unexpectedly (${exitReason})`),
        });
      }
      // POO-502 r3: the worker can no longer ack — its acks die with the
      // process. The main-process registry is the last authority: report the
      // never-acked steers undelivered BEFORE the queue completes (both the
      // crash and the planned-restart branch; on a user stop the suppression
      // flag clears silently instead). This also closes the plan's known
      // remaining gap "crash after redirect, before ack" at the main-process
      // layer — the steered message is re-queued and replayed by the session
      // layer instead of vanishing with the dead worker.
      this.flushPendingSteerAcksAsUndelivered();
      this.eventQueue.complete();
    }

    // Reject pending mini completions with error (not null) so callers
    // get a meaningful error instead of silently returning "no response"
    const exitReason = signal ? `signal ${signal}` : `code ${code}`;
    for (const [, pending] of this.pendingMiniCompletions) {
      pending.reject(new Error(`Pi subprocess exited unexpectedly (${exitReason})`));
    }
    this.pendingMiniCompletions.clear();

    // Reject pending llm_query calls (call_llm in-flight during subprocess crash)
    for (const [, pending] of this.pendingLlmQueries) {
      pending.reject(new Error(`Pi subprocess exited unexpectedly (${exitReason})`));
    }
    this.pendingLlmQueries.clear();
    this.pendingLlmQueryCancellers.clear();

    // POO-533 (FR-14): a crashed worker rejects every in-flight brain — the
    // coordinator maps the rejection onto a `failed` settlement, never a
    // half state.
    this.rejectPendingDelegatesForSubprocessExit(exitReason);

    // Reject pending ensure_session_ready requests
    for (const [, pending] of this.pendingEnsureSessionReady) {
      pending.reject(new Error(`Pi subprocess exited unexpectedly (${exitReason})`));
    }
    this.pendingEnsureSessionReady.clear();

    // Reject pending compact requests
    for (const [, pending] of this.pendingCompactions) {
      pending.reject(new Error(`Pi subprocess exited unexpectedly (${exitReason})`));
    }
    this.pendingCompactions.clear();

    for (const [, pending] of this.pendingRuntimeConfigUpdates) {
      pending.reject(new Error(`Pi subprocess exited unexpectedly (${exitReason})`));
    }
    this.pendingRuntimeConfigUpdates.clear();

    // Reject all pending tool executions
    for (const [, pending] of this.pendingToolExecutions) {
      pending.reject(new Error('Pi subprocess exited'));
    }
    this.pendingToolExecutions.clear();

    // Drop any cached pre-tool metadata for the dead subprocess.
    this.preToolMetadataByCallId.clear();
  }

  /**
   * Ask subprocess to create/verify the primary session (without sending a prompt)
   * and return the active Pi session ID.
   */
  private async requestEnsureSessionReady(): Promise<string | null> {
    await this.ensureSubprocess();

    const id = `ensure-ready-${++this.rpcIdCounter}`;
    const timeoutMs = 15_000;

    return new Promise<string | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingEnsureSessionReady.delete(id);
        reject(new Error(`ensure_session_ready timed out after ${Math.floor(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingEnsureSessionReady.set(id, {
        resolve: (sessionId) => {
          clearTimeout(timer);
          resolve(sessionId);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.send({ type: 'ensure_session_ready', id });
    });
  }

  /**
   * Ask subprocess to compact the active session context.
   */
  private async requestCompact(customInstructions?: string): Promise<{ summary: string; firstKeptEntryId: string; tokensBefore: number } | null> {
    await this.ensureSubprocess();

    const id = `compact-${++this.rpcIdCounter}`;
    // GPT-backed Pi compactions on large conversations can legitimately take 60-120s
    // (single blocking OpenAI summary call, no progress stream). 5 min covers realistic
    // cases; truly hung subprocesses are caught by the stdio death watchdog.
    const timeoutMs = 300_000;

    return new Promise<{ summary: string; firstKeptEntryId: string; tokensBefore: number } | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCompactions.delete(id);
        reject(new Error(`compact timed out after ${Math.floor(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingCompactions.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.send({ type: 'compact', id, customInstructions });
    });
  }

  /**
   * Ask subprocess to refresh runtime-affecting custom endpoint config in-place.
   */
  private async requestRuntimeConfigUpdate(update: BackendRuntimeUpdate): Promise<boolean> {
    if (!this.subprocess) return true;

    const id = `runtime-config-${++this.rpcIdCounter}`;
    const timeoutMs = 15_000;
    const runtime = update.runtime ?? {};

    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRuntimeConfigUpdates.delete(id);
        reject(new Error(`update_runtime_config timed out after ${Math.floor(timeoutMs / 1000)}s`));
      }, timeoutMs);

      this.pendingRuntimeConfigUpdates.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      this.send({
        type: 'update_runtime_config',
        id,
        model: update.model,
        providerType: update.providerType,
        authType: update.authType,
        baseUrl: runtime.baseUrl,
        customEndpoint: runtime.customEndpoint,
        customModels: runtime.customModels,
      });
    });
  }

  /**
   * Ensure branched Pi sessions are backend-ready before first user message.
   * Called by SessionManager during branch creation to avoid creating
   * transcript-only branches without real Pi session context.
   */
  override async ensureBranchReady(): Promise<void> {
    const isBranchedSession = !!this.config.session?.branchFromMessageId;
    if (!isBranchedSession) return;

    // Branched sessions must include parent session path metadata for Pi forking.
    if (!this.config.session?.branchFromSessionPath) {
      throw new Error('Pi branch preflight failed: missing branchFromSessionPath metadata');
    }

    const sessionId = await this.requestEnsureSessionReady();
    if (!sessionId) {
      throw new Error('Pi branch preflight failed: subprocess did not provide a session ID');
    }

    if (this.piSessionId !== sessionId) {
      this.piSessionId = sessionId;
      this.config.onSdkSessionIdUpdate?.(sessionId);
    }
  }

  // ============================================================
  // Chat (AsyncGenerator backed by the subprocess event queue)
  // ============================================================

  /**
   * POO-196 R3 P12-5 + POO-205 C7a (R12): the project-context block rides
   * EVERY turn's system prompt (first and resumed alike) — on the system
   * side, never as a fabricated user message. The live override pushed by
   * the session layer (`updateProjectContext`) shadows the session-config
   * snapshot, so admin-side instruction edits take effect on the CURRENT
   * turn. Kept as a method so the per-turn read is directly testable.
   */
  protected buildTurnSystemPrompt(baseSystemPrompt: string): string {
    // POO-526: the stable project id rides the same block as its own line.
    const { context: projectContext, projectId } = this.effectiveProjectContext();
    return projectContext
      ? `${baseSystemPrompt}\n\n${formatProjectContextSystemAppend(projectContext, projectId)}`
      : baseSystemPrompt;
  }

  // ============================================================
  // POO-349 U2b — on-demand context gating & host bookkeeping
  // ============================================================

  /**
   * POO-357 Plan A Step 3b — the tri-state EXECUTION MODE for the current
   * turn, straight from the provider-aware router: the tri-state setting
   * (`getContextOnDemandSetting()`) plus the CURRENT runtime/model.
   *
   * `'off'` — flow inactive outright. `'native'` — POO-354 header-tail
   * on-demand (verified DeepSeek, and every interceptor-supported model under
   * explicit `true` except GLM). `'dispatcher'` — the spike-validated GLM
   * fixed-header full dispatcher (custom/managed endpoints under `'auto'`,
   * first-party `zai`/`zhipu` standard Pi under `'auto'`, and ANY
   * interceptor-supported GLM under explicit `true`). Mid-session model
   * switches re-evaluate through the same registration-drift sync as before
   * (both derived gates below participate in it).
   */
  protected resolveCurrentOnDemandMode(): PiOnDemandMode {
    return resolveContextOnDemandMode({
      setting: getContextOnDemandSetting(),
      runtime: getBackendRuntime(this.config),
      modelId: this.getModel(),
    });
  }

  /**
   * The context-on-demand flow is active in BOTH execution shapes —
   * `'native'` (DeepSeek header-tail on-demand) and `'dispatcher'` (GLM
   * fixed-header `use_tool` dispatcher) — and inactive only on `'off'`
   * (unverified providers/models under `'auto'`: Google/Bedrock and endpoints
   * without an interceptor-supported API never activate it — their requests
   * are not intercepted, so the unloaded tools would be silently uncallable).
   */
  protected isOnDemandContextActive(): boolean {
    return this.resolveCurrentOnDemandMode() !== 'off';
  }

  /**
   * POO-356 review — the use_tool dispatcher entry's OWN fail-closed gate,
   * deliberately independent from {@link isOnDemandContextActive}.
   *
   * Step 3b wiring: the gate is true exactly when the router picks
   * `'dispatcher'` — GLM models on custom/managed endpoints (and first-party
   * `zai`/`zhipu` standard Pi) under `'auto'`, plus ANY interceptor-supported
   * GLM under explicit `true`. Native on-demand models (verified DeepSeek)
   * and every `'off'` model keep it false: such sessions register `load_tools`
   * but must never register — or accept — `use_tool`, so every use_tool
   * surface (registration, execute path, pre-tool-use pipeline) stays
   * fail-closed outside dispatcher mode.
   */
  protected isUseToolDispatcherActive(): boolean {
    return this.resolveCurrentOnDemandMode() === 'dispatcher';
  }

  protected override supportsOnDemandContext(): boolean {
    return this.isOnDemandContextActive();
  }

  // ============================================================
  // POO-590 — tool usage counters (exposure / load / call)
  // ============================================================

  /**
   * The local-only write seam for the usage counters. Production appends one
   * JSONL line per event to `tool-usage.jsonl` in THIS session's store
   * directory (resolveSessionDir() — the same directory delegate-log.jsonl
   * lives in); tests replace the whole sink (TU-03 fault injection). Not a
   * field-initializer arrow so the seam re-resolves the directory lazily per
   * event (a mid-session store-dir change follows automatically).
   *
   * P2-5 (POO-590 review): append failures ride the sink's LOCAL onWarn
   * channel → {@link warnToolUsageFailureOnce} (the onDebug → sessionLog
   * family, exactly like the delegate-log append warning). Never diag-log.
   */
  private toolUsageSink: ToolUsageSink = createJsonlFileToolUsageSink(() => {
    const sessionDir = this.resolveSessionDir();
    return sessionDir ? join(sessionDir, TOOL_USAGE_LOG_FILENAME) : undefined;
  }, (reason) => this.warnToolUsageFailureOnce('write failed', reason));

  /**
   * P2-5 (POO-590 review) — LOCAL warn-once for counter write failures. A
   * counter that silently drops every line is indistinguishable from a
   * healthy one; a counter that warns per event spams the session log. So:
   * the FIRST failure per reason per session warns through {@link onDebug}
   * (production: sessionLog — the same channel the delegate-log append
   * failure uses), and every later failure with the same reason stays
   * silent. In-memory only (per agent = per session); HARD BOUNDARY: never
   * diag-log, never any outbound mirror (plan §硬边界).
   */
  private toolUsageWarnedReasons = new Set<string>();

  private warnToolUsageFailureOnce(cause: string, reason: string): void {
    if (this.toolUsageWarnedReasons.has(reason)) return;
    this.toolUsageWarnedReasons.add(reason);
    try {
      this.onDebug?.(`[PiAgent] tool-usage log ${cause} (local counters stay best-effort; not warned again for this reason): ${reason}`);
    } catch {
      // Even the warn channel is best-effort — a throwing host onDebug must
      // not escape the counter's swallow contract (plan §失败语义).
    }
  }

  /**
   * Record ONE usage event. Fail-closed by contract (plan §失败语义): ANY
   * error inside the counter path — a throwing sink, a throwing model/mode
   * resolution — is swallowed here and never reaches the session's main
   * path. Context fields (ts / sessionId / model / onDemandMode / backend)
   * are filled centrally so the wiring points stay one-liners.
   *
   * P1-1 (POO-590 review): {@link resolveCurrentOnDemandMode} re-reads the
   * on-disk config on EVERY call, so the mode is resolved exactly ONCE per
   * event here — never twice via the derived boolean gates — and the
   * exposure loop passes its pre-resolved mode in (one resolution per turn,
   * not one per catalog tool).
   */
  private recordToolUsage(event: { kind: ToolUsageKind; tool: string; outcome: ToolUsageOutcome; onDemandMode?: PiOnDemandMode }): void {
    try {
      this.toolUsageSink.record({
        ts: Date.now(),
        kind: event.kind,
        tool: event.tool,
        outcome: event.outcome,
        sessionId: this._sessionId,
        model: this.getModel(),
        onDemandMode: event.onDemandMode ?? this.resolveCurrentOnDemandMode(),
        backend: 'pi',
      } satisfies ToolUsageEvent);
    } catch (error) {
      // Counters are best-effort — never break the turn. P2-5: the failure is
      // still surfaced locally, ONCE per session and reason (same channel
      // family as the delegate-log append warning — sessionLog, never
      // diag-log or any outbound mirror).
      this.warnToolUsageFailureOnce(
        'record failed',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * POO-590 exposure — one event per tool that ACTUALLY appears in this
   * turn's `<tool_catalog>` block (extracted for unit tests, like the other
   * chatImpl assemblers). An empty block (no on-demand tools this turn)
   * contributes nothing — "actually appears" is the counting criterion, not
   * "flow is active". outcome is always 'ok': exposure has no failure
   * concept. Called from chatImpl on EVERY send (replays and re-entries each
   * count; native already-loaded tools stay exposed every turn).
   *
   * P1-1 (POO-590 review): the mode is resolved ONCE for the whole catalog
   * (a 60-tool turn would otherwise re-read the on-disk config 60 times
   * through the per-event resolution) and passed down pre-resolved.
   */
  private recordCatalogExposure(
    catalogBlock: string,
    catalogTools: ReadonlyArray<{ name: string }>,
  ): void {
    if (!catalogBlock) return;
    const onDemandMode = this.resolveCurrentOnDemandMode();
    for (const catalogTool of catalogTools) {
      this.recordToolUsage({ kind: 'exposure', tool: catalogTool.name, outcome: 'ok', onDemandMode });
    }
  }

  /**
   * The eligible session-tool defs of the CURRENT turn — the same source as
   * buildSessionToolDefs() (which also includes load_tools exactly when the
   * on-demand flow is active). Names are canonical (`mcp__session__<name>`).
   */
  private currentEligibleSessionToolNames(): Set<string> {
    return new Set(this.buildSessionToolDefs().map(def => def.name));
  }

  /**
   * The on-demand catalog the load_tools handler serves this turn: current
   * eligible session tools minus the RESIDENT core (`load_tools` AND
   * `request_user_input` — both are always active, never loadable), as bare
   * name + description pairs. Never includes anything outside the turn's
   * eligibility. Excluding the residents here is what keeps
   * `load_tools({ query: "user" })` from matching the already-resident
   * `request_user_input` and burning query quota on it.
   */
  private getOnDemandCatalogTools(): Array<{ name: string; description: string }> {
    return PiAgent.catalogToolsFromEligibleDefs(this.buildSessionToolDefs());
  }

  /**
   * POO-590 review P3-7 — the ONE resident-exclusion derivation every catalog
   * consumer shares, so chatImpl derives the send-time catalog from the SAME
   * eligibleDefs snapshot the header/mention scan use instead of rebuilding
   * buildSessionToolDefs() a second time per turn.
   */
  private static catalogToolsFromEligibleDefs(
    defs: ReadonlyArray<{ name: string; description: string }>,
  ): Array<{ name: string; description: string }> {
    return defs
      // POO-356 Step 3a: the FULL resident set (load_tools, request_user_input
      // AND the use_tool dispatcher entry) is never loadable — the dispatcher
      // itself must never appear in the catalog or be delivered by load_tools.
      .filter(def => !isOnDemandResidentBareName(def.name.slice(SESSION_TOOL_NAME_PREFIX.length)))
      .map(def => ({
        name: def.name.slice(SESSION_TOOL_NAME_PREFIX.length),
        description: def.description,
      }));
  }

  /**
   * Register a loaded session tool for the rest of the session (order
   * preserving). Returns true when it was newly added.
   */
  private addLoadedSessionTool(canonicalName: string): boolean {
    if (this._loadedSessionTools.includes(canonicalName)) return false;
    this._loadedSessionTools.push(canonicalName);
    return true;
  }

  /**
   * POO-349 U2b CTX-05 self-healing promotion — the ONE helper every
   * legitimate execution branch of {@link executeSessionTool} passes through
   * (registry tools AND backend-executed tools alike; the review found the
   * backend branches early-returning around the old inline block).
   *
   * When the on-demand flow is active and the model directly used an
   * UNLOADED but ELIGIBLE session tool and the execution SUCCEEDED, promote
   * it into the loaded set so it stays in the request header for the rest of
   * the session, and report it into the request-local collector so the
   * tool_execute_response atomically carries the new names.
   *
   * Never promotes:
   * - failed or permission-blocked calls (`result.isError` — the gate
   *   branches return before reaching here anyway);
   * - resident tools (`load_tools`, `request_user_input` — always active,
   *   never bookkept into the loaded set);
   * - ineligible (capability-revoked / unknown) tools — they never match
   *   `eligibleNames`.
   */
  private maybePromoteSelfHealedSessionTool(
    toolName: string,
    result: { isError?: boolean },
    eligibleNames: ReadonlySet<string> | null,
    onDemandCollector: OnDemandActivationCollector | undefined,
  ): void {
    if (!eligibleNames || result.isError) return;
    // POO-356 Step 3a: the dispatcher entry itself is never bookkept into the
    // loaded set (defensive — dispatched calls route through
    // suppressSelfHealPromotion and never reach the promotion helper).
    if (toolName === USE_TOOL_TOOL_NAME) return;
    if (ON_DEMAND_RESIDENT_TOOL_NAMES.has(toolName)) return;
    if (!eligibleNames.has(`${SESSION_TOOL_NAME_PREFIX}${toolName}`)) return;
    if (this.addLoadedSessionTool(`${SESSION_TOOL_NAME_PREFIX}${toolName}`)) {
      onDemandCollector?.newlyActivated.push(`${SESSION_TOOL_NAME_PREFIX}${toolName}`);
    }
  }

  /**
   * Assemble the `activeSessionTools` set a turn sends to the subprocess
   * (POO-349 U2b, extracted for unit tests).
   *
   * `'dispatcher'` mode (POO-357 Step 3b): the header is FROZEN to the fixed
   * resident set that is currently eligible — load_tools, use_tool, plus
   * request_user_input when this turn's capability bit allows it — in that
   * deterministic order. `_loadedSessionTools` is NEVER consulted: loaded
   * schemas ride the load_tools result text and per-turn
   * `<preloaded_tool_schemas>` blocks instead, so `body.tools[]` stays
   * byte-identical across turns (spike gate G1) and GLM's prompt cache keeps
   * hitting.
   *
   * `'native'` mode: the resident core (load_tools, plus request_user_input
   * when this turn's capability bit allows it) followed by the session's
   * loaded tools INTERSECTED with the current turn's eligible names —
   * eligibility revoked mid-session (desktop → messaging switch, capability
   * flip) drops a tool out at send time even though it stays in
   * `_loadedSessionTools` for later turns.
   */
  private computeTurnActiveSessionTools(
    eligibleNameSet: ReadonlySet<string>,
    allowRequestUserInput: boolean,
  ): string[] {
    if (this.isUseToolDispatcherActive()) {
      const resident: string[] = [
        `${SESSION_TOOL_NAME_PREFIX}${LOAD_TOOLS_TOOL_NAME}`,
        USE_TOOL_TOOL_NAME_PREFIXED,
      ];
      if (allowRequestUserInput && eligibleNameSet.has(`${SESSION_TOOL_NAME_PREFIX}request_user_input`)) {
        resident.push(`${SESSION_TOOL_NAME_PREFIX}request_user_input`);
      }
      return resident;
    }
    const residentCore = [`${SESSION_TOOL_NAME_PREFIX}${LOAD_TOOLS_TOOL_NAME}`];
    if (allowRequestUserInput) {
      residentCore.push(`${SESSION_TOOL_NAME_PREFIX}request_user_input`);
    }
    return [...new Set([
      ...residentCore,
      ...this._loadedSessionTools.filter(name => eligibleNameSet.has(name)),
    ])];
  }

  /**
   * POO-349 CTX-04 follow-up (extracted for unit tests): the per-turn hint
   * for the on-demand tools ALREADY in `promptActiveSessionTools`. The
   * resident core never appears — it is always in the header and is never
   * something the model needs to load.
   *
   * POO-357 Step 3b: dispatcher mode NEVER emits `<active_tools>` — its text
   * says the definitions sit in the tool list and to "call these directly by
   * name", which is only true in the native header-tail shape. In dispatcher
   * mode loaded schemas ride `<preloaded_tool_schemas>` instead (which carries
   * its own use_tool call instructions), so the hint is always empty there.
   */
  private computeTurnActiveToolsHint(promptActiveSessionTools: readonly string[] | undefined): string {
    if (this.isUseToolDispatcherActive()) return '';
    return formatActiveToolsHint((promptActiveSessionTools ?? []).filter(
      // POO-356 Step 3a: the full resident set (incl. use_tool) never appears —
      // it is always invocable and never something the model needs to load.
      name => !isOnDemandResidentBareName(name.slice(SESSION_TOOL_NAME_PREFIX.length)),
    ));
  }

  /**
   * POO-357 Step 3b — the stable-prefix `<dispatcher_instructions>` block,
   * byte-identical in wording to the GO_V1 arm of the POO-355 spike
   * (`glm-dispatcher-spike.ts` `buildDispatcherInstructions`) that scored
   * 12/12 behavior / 10/10 first-try Zod on `glm-5.3-flash`. It rides the
   * system prompt right beside `<tool_catalog>`, BEFORE the volatile
   * contextParts, so the prefix stays byte-stable across turns. The resident
   * list mirrors the FROZEN header of {@link computeTurnActiveSessionTools}
   * (request_user_input only when this turn's capability bit allows it).
   */
  private buildDispatcherInstructionsBlock(eligibleNameSet: ReadonlySet<string>): string {
    const residents: string[] = [];
    if (eligibleNameSet.has(`${SESSION_TOOL_NAME_PREFIX}request_user_input`)) {
      residents.push(`${SESSION_TOOL_NAME_PREFIX}request_user_input`);
    }
    residents.push(`${SESSION_TOOL_NAME_PREFIX}${LOAD_TOOLS_TOOL_NAME}`, USE_TOOL_TOOL_NAME_PREFIXED);
    return [
      '<dispatcher_instructions>',
      'Tool loading protocol for this session:',
      `- The ONLY session tools in your top-level tool list are: ${residents.join(', ')}. The tools listed in <tool_catalog> are NOT in your tool list.`,
      '- To use a <tool_catalog> tool: call mcp__session__load_tools first ({"tools":["<name>"]} or {"query":"<keywords>"}) — its result returns the tool\'s full description and input JSON Schema — then invoke it via mcp__session__use_tool({"name":"<tool_name>","arguments":{...}}).',
      '- If a tool\'s input JSON Schema already appeared earlier in this conversation (load_tools result or <preloaded_tool_schemas>), call mcp__session__use_tool directly WITHOUT calling load_tools again.',
      '- mcp__session__use_tool "arguments" must be a JSON OBJECT matching the target tool schema — never a JSON string.',
      '</dispatcher_instructions>',
    ].join('\n');
  }

  /**
   * POO-357 Step 3b — record a mention-preloaded tool's canonical name in the
   * inline delivered set. Dispatcher mode never writes `_loadedSessionTools`
   * (the header is frozen); the delivered set drives the per-turn
   * `<preloaded_tool_schemas>` emission instead.
   */
  private recordInlineSchemaDelivered(canonical: string): void {
    if (!this._inlineSchemaDeliveredTools.includes(canonical)) {
      this._inlineSchemaDeliveredTools.push(canonical);
    }
  }

  /**
   * POO-357 Step 3b — bookkeep ONE mention hit by execution mode: dispatcher
   * mode records the tool's inline schema delivery (the header never changes,
   * the delivered set drives `<preloaded_tool_schemas>`); native mode appends
   * the tool to the session's loaded header set (POO-349 U2b behavior).
   */
  private recordMentionedSessionToolHit(canonical: string): void {
    if (this.isUseToolDispatcherActive()) {
      this.recordInlineSchemaDelivered(canonical);
    } else {
      this.addLoadedSessionTool(canonical);
    }
  }

  /**
   * POO-357 Step 3b — assemble THIS turn's `<preloaded_tool_schemas>` block
   * (append-only user-message block, NEVER the system prompt or
   * `body.tools[]`): every catalog-eligible tool whose inline schema has been
   * delivered this session (mention preload or an earlier load_tools result)
   * but is NOT still present in the current context (not emitted since the
   * last compaction). Entries render in the same stable catalog order as
   * `<tool_catalog>`; each emitted name joins `_inlineSchemaEmittedSinceCompact`
   * so the block is emitted at most once per tool per compaction cycle — the
   * exact mirror of the POO-355 spike's mention-preload + post-compact
   * re-emission. Returns '' (zero bytes) when nothing needs (re)emitting.
   */
  private buildTurnPreloadedSchemasBlock(
    catalogBareNames: readonly string[],
    eligibleDefs: ReadonlyArray<SessionToolProxyDef>,
  ): string {
    const emittedSinceCompact = new Set(
      this._inlineSchemaEmittedSinceCompact.map(name => name.slice(SESSION_TOOL_NAME_PREFIX.length)),
    );
    const delivered = new Set(
      this._inlineSchemaDeliveredTools.map(name => name.slice(SESSION_TOOL_NAME_PREFIX.length)),
    );
    const schemasToPreload = catalogBareNames.filter(
      bare => delivered.has(bare) && !emittedSinceCompact.has(bare),
    );
    if (schemasToPreload.length === 0) return '';
    const defsByBare = new Map(
      eligibleDefs.map(def => [def.name.slice(SESSION_TOOL_NAME_PREFIX.length), def]),
    );
    const entries: string[] = [];
    for (const bare of schemasToPreload) {
      const def = defsByBare.get(bare);
      // Eligibility revoked mid-session — never leak a stale schema.
      if (!def) continue;
      entries.push(formatInlineToolSchemaEntry(bare, def.description, def.inputSchema));
      const canonical = `${SESSION_TOOL_NAME_PREFIX}${bare}`;
      if (!this._inlineSchemaEmittedSinceCompact.includes(canonical)) {
        this._inlineSchemaEmittedSinceCompact.push(canonical);
      }
    }
    if (entries.length === 0) return '';
    return [
      '<preloaded_tool_schemas>',
      'Tool schemas preloaded for this turn (call via mcp__session__use_tool({ name: "<name>", arguments: { ... } }) without calling load_tools again):',
      '',
      entries.join('\n\n'),
      '</preloaded_tool_schemas>',
    ].join('\n');
  }

  /**
   * POO-357 Step 3b — a compaction just completed (manual /compact RPC
   * success or adapter-reported auto-compaction). The inline schemas lived in
   * conversation messages the compaction removed, so the "still in context"
   * set resets; `_inlineSchemaDeliveredTools` survives (it is what knows the
   * schemas are legitimate) and drives the re-emission on the next dispatcher
   * turn — exactly the spike's `emittedSinceCompact.clear()` behavior.
   */
  private handleContextCompacted(): void {
    this._inlineSchemaEmittedSinceCompact.length = 0;
  }

  /**
   * Wrap the cached SessionToolContext with a REQUEST-LOCAL onDemandTools
   * view. The activation bookkeeping mutates the session-wide
   * `_loadedSessionTools` (shared truth), but reports each activation into
   * the request-local collector so two PARALLEL tool_execute_requests each
   * attach their own newly-activated names to their own
   * tool_execute_response — never a shared mutable "pending" field.
   */
  private wrapContextForOnDemand(
    baseCtx: SessionToolContext,
    collector: OnDemandActivationCollector | undefined,
  ): SessionToolContext {
    // POO-356 review: per-request lazy cache of the eligible defs, keyed by
    // canonical name — filled on the first getInlineToolSchema call (see the
    // hook below), never rebuilt for subsequent lookups of this request.
    let inlineDefsByCanonicalName: Map<string, SessionToolProxyDef> | null = null;
    const requestOnDemand: OnDemandToolsContext = {
      getEligibleTools: () => this.getOnDemandCatalogTools(),
      activateTools: (names: readonly string[]) => {
        const eligible = this.currentEligibleSessionToolNames();
        const newlyActivated: string[] = [];
        const alreadyActive: string[] = [];
        for (const bareName of names) {
          const canonical = `${SESSION_TOOL_NAME_PREFIX}${bareName}`;
          // Fail closed: a name outside this turn's eligibility is never
          // activated (and never echoed back as activated).
          if (!eligible.has(canonical)) continue;
          // POO-349 review item 5: a RESIDENT tool that is eligible this turn
          // (request_user_input when the capability bit allows it, load_tools,
          // and — POO-356 Step 3a — the use_tool dispatcher entry) is always
          // active — acknowledge it as already active (friendly "no change"
          // reply) but never write it into _loadedSessionTools and never
          // report it as newly activated / collector / activeSessionTools.
          if (isOnDemandResidentBareName(bareName)) {
            alreadyActive.push(bareName);
            continue;
          }
          if (!this.addLoadedSessionTool(canonical)) {
            alreadyActive.push(bareName);
          } else {
            newlyActivated.push(bareName);
            collector?.newlyActivated.push(canonical);
            // POO-590: load — native (header) delivery. One event per tool
            // the load_tools call ACTIVATED this time; alreadyActive names
            // (repeat loads) are deliberately NOT counted — only first
            // delivery is a load.
            this.recordToolUsage({ kind: 'load', tool: bareName, outcome: 'ok' });
          }
        }
        return { newlyActivated, alreadyActive };
      },
      // POO-350 U3: resolve skill slugs against STRICTLY this turn's available
      // skill snapshot. Hits return the full (never truncated) description,
      // matching globs and the exact SKILL.md path — reading that file stays on
      // the existing turn-authorization path (checkCanonicalSkillUse), which
      // this lookup deliberately does not touch. Slugs outside the snapshot go
      // to `missing` as plain echoes of the model's own input — nothing about
      // unavailable/unauthorized skills leaks.
      loadSkills: (slugs: readonly string[]): { found: OnDemandSkillDetail[]; missing: string[] } => {
        const snapshot = this._currentTurnSkills ?? [];
        const bySlug = new Map(snapshot.map(skill => [skill.slug, skill]));
        const found: OnDemandSkillDetail[] = [];
        const missing: string[] = [];
        const seen = new Set<string>();
        for (const rawSlug of slugs) {
          const slug = rawSlug.trim();
          if (!slug || seen.has(slug)) continue;
          seen.add(slug);
          const skill = bySlug.get(slug);
          if (!skill) {
            if (!missing.includes(slug)) missing.push(slug);
            continue;
          }
          found.push({
            slug: skill.slug,
            name: skill.metadata.name,
            description: skill.metadata.description,
            ...(skill.metadata.globs?.length ? { globs: [...skill.metadata.globs] } : {}),
            readPath: join(skill.path, 'SKILL.md'),
          });
        }
        return { found, missing };
      },
      // POO-356 Plan A Step 3a — inline-schema (dispatcher) delivery hooks.
      // They are mounted unconditionally (the load_tools handler only consults
      // them when deliveryMode is 'inline-schema', which Step 3b wires to the
      // dispatcher gate): the full model-facing definition comes from the
      // CURRENT registration source (buildSessionToolDefs — supplemented
      // descriptions and wire JSON Schemas, exactly what the header would
      // carry), and delivered schemas are recorded so they can be re-emitted
      // after /compact.
      // POO-356 review: buildSessionToolDefs assembles the whole proxy list
      // (supplements, description patches), so the eligible defs are built
      // ONCE — lazily, on the first lookup — and every later lookup in this
      // request reads the cached map instead of rebuilding per tool.
      getInlineToolSchema: (bareName: string): { description: string; inputSchema: Record<string, unknown> } | undefined => {
        if (!inlineDefsByCanonicalName) {
          inlineDefsByCanonicalName = new Map(this.buildSessionToolDefs().map(def => [def.name, def]));
        }
        const def = inlineDefsByCanonicalName.get(`${SESSION_TOOL_NAME_PREFIX}${bareName}`);
        if (!def) return undefined;
        return { description: def.description, inputSchema: def.inputSchema };
      },
      // POO-357 Step 3b: the delivery mode rides the dispatcher gate —
      // 'inline-schema' keeps body.tools[] frozen (schemas in the result
      // text, invocation via mcp__session__use_tool); 'header' keeps the
      // byte-identical POO-354 activation behavior for native on-demand.
      deliveryMode: this.isUseToolDispatcherActive() ? 'inline-schema' : 'header',
      markSchemaDelivered: (bareNames: readonly string[]): void => {
        for (const bareName of bareNames) {
          // POO-590: load — dispatcher (inline-schema) delivery. The
          // load_tools handler calls this with exactly the `loaded` list it
          // delivered, once per delivered tool, and from no other path. The
          // delivered list is NOT filtered against the already-delivered set
          // (deliverable() only checks catalog eligibility), so a REPEATED
          // load_tools delivery of the same name counts again — that is the
          // plan's dispatcher counting rule ("以 loaded 列表为准"): each
          // delivery is a fresh schema drop into the context, not an
          // idempotent activation. The NATIVE path counts differently — one
          // event per newlyActivated tool, alreadyActive repeats NOT counted.
          this.recordToolUsage({ kind: 'load', tool: bareName, outcome: 'ok' });
          const canonical = `${SESSION_TOOL_NAME_PREFIX}${bareName}`;
          if (!this._inlineSchemaDeliveredTools.includes(canonical)) {
            this._inlineSchemaDeliveredTools.push(canonical);
          }
          // POO-357 Step 3b: a load_tools result JUST entered the current
          // context, so the schema is "emitted" until the next compaction
          // removes it (the set clears on compaction; the delivered set
          // survives and drives the re-emission).
          if (!this._inlineSchemaEmittedSinceCompact.includes(canonical)) {
            this._inlineSchemaEmittedSinceCompact.push(canonical);
          }
        }
      },
    };
    return { ...baseCtx, onDemandTools: requestOnDemand };
  }

  protected async *chatImpl(
    messageParam: string,
    attachments?: FileAttachment[],
    options?: ChatOptions
  ): AsyncGenerator<AgentEvent> {
    const originalCanonicalTurnId = this.getCanonicalTurnId();
    let message = messageParam;
    // Reset state for new turn
    this._isProcessing = true;
    this.abortReason = undefined;
    this.eventQueue.reset();
    // POO-502: a fresh turn starts with an empty ack registry — every entry
    // the previous turn left was already reported undelivered by its
    // turn-end fallback (or the subprocess acked it). The user-stop
    // suppression flag is a per-turn latch: the next turn reports again.
    this.pendingSteerAcks.clear();
    this.suppressSteerReports = false;
    this.currentUserMessage = message;
    this.adapter.startTurn();

    // Fire UserPromptSubmit hook event (fire-and-forget)
    this.emitAutomationEvent('UserPromptSubmit', {
      hook_event_name: 'UserPromptSubmit',
      prompt: message,
    });

    // Refresh session-scoped tool callbacks (for SubmitPlan, source auth, etc.)
    // IMPORTANT: merge (don't replace) so SessionManager-provided browserPaneFns
    // survives across turns.
    const sessionId = this.config.session?.id;
    if (sessionId) {
      // GENERATION BINDING: this merge runs
      // PER TURN — capture THIS turn's generation into the closure now. Any
      // proxy-forwarded question callback of this turn carries the captured
      // value immutably, even if a newer turn re-stamps the field before the
      // callback executes.
      const generationAtRegistration = this.sessionTurnGeneration
      // R51: the per-turn merge REPLACES the session's callback lease — the
      // returned lease is handed back to the SessionManager so the OWNER's
      // disposal cleanup stays bound to the CURRENT record/guard pair.
      // R52-B/R53: owner-verified merge — a stale runtime arriving after a
      // same-id successor published its lease is REJECTED here instead of
      // silently merging into the successor's record. FAIL CLOSED: no
      // token-less merge path exists.
      const ownerToken = this.config.sessionCallbackOwnerToken
      if (!ownerToken) {
        throw new Error(`SESSION_CALLBACK_OWNER_TOKEN_REQUIRED (session ${sessionId}: per-turn merge must carry the runtime owner token)`)
      }
      const lease = mergeSessionScopedToolCallbacks(
        sessionId,
        {
          onPlanSubmitted: (planPath) => this.onPlanSubmitted?.(planPath), // POO-565 U5: outcome forwarded
          // POO-565 U8 (Q22): the per-turn merge forwards the confirmation
          // callback into the registry so the POO-566 tool can reach it.
          onPlanModeRequested: async (request) => {
            if (!this.onPlanModeRequested) return { outcome: 'declined' as const };
            return await this.onPlanModeRequested(request);
          },
          onAuthRequest: (request) => this.onAuthRequest?.(request),
          onQuestionRequested: (questions) => this.onQuestionRequested?.(questions, generationAtRegistration),
          // POO-331 S3: the per-turn merge carries the SAME generation capture
          // — a proxy-forwarded app decision of this turn always carries THIS
          // turn's immutable value, even if a newer turn re-stamped the field.
          onAppDecisionRequested: (decision) => this.onAppDecisionRequested?.(decision, generationAtRegistration),
          getTurnGeneration: () => this.sessionTurnGeneration,
          // POO-196: same live factory forward the Claude registration uses —
          // the facade resolves at tool-call time, never cached in the record.
          getProjectContext: () => this.getProjectContext?.() ?? null,
          // POO-486 U2: same live factory forward for the connector facade.
          getConnectorTools: () => this.getConnectorTools?.() ?? null,
          // POO-667 C0 (C7-D1): same live factory forward for the capability
          // facade — the per-turn merge keeps the registry record current
          // across generation refreshes.
          getCapabilityTools: () => this.getCapabilityTools?.() ?? null,
          // POO-450 (U6): same live factory forward for the file-edit facade.
          getFileEditAt: () => this.getFileEditAt?.() ?? null,
          queryFn: (request) => this.queryLlm(request),
        },
        ownerToken,
      );
      this.config.onSessionCallbackLeaseChanged?.(lease);
    }
    try {
      // Ensure subprocess is spawned and ready
      // POO-438 (final re-review must-fix): snapshot the SAME teardown
      // generation the handshake guard uses — BEFORE the attempt. A teardown
      // landing during this attempt (destroy / disposeForRestart / reconnect /
      // clearHistory …) increments it, and must stay recognisable below even
      // though the RETRY's own spawnSubprocess takes a FRESH snapshot and
      // would otherwise see "unchanged".
      const teardownGenerationAtAttemptStart = this.subprocessTeardownGeneration;
      try {
        await this.ensureSubprocess();
      } catch (subprocessError) {
        const errorMsg = subprocessError instanceof Error ? subprocessError.message : String(subprocessError);
        this.debug(`Failed to spawn Pi subprocess: ${errorMsg}`);

        // If resume failed, clear and try fresh
        if (this.piSessionId && !options?.isRetry) {
          if (this.subprocessTeardownGeneration !== teardownGenerationAtAttemptStart) {
            // POO-438 (final re-review must-fix): the runtime was torn down
            // WHILE this attempt was in flight. The resume retry below would
            // cold-start a replacement child — its spawnSubprocess snapshots a
            // FRESH generation and sees "unchanged" — and the turn would then
            // execute on a runtime the session layer has discarded, leaving an
            // orphan subprocess. Exactly what the handshake guard forbids:
            // fail the turn through the normal subprocess-failure path instead
            // (the failed child is already dead — the teardown killed it).
            throw subprocessError;
          }
          this.piSessionId = null;
          this.killSubprocess();
          this.clearSessionForRecovery();

          const recoveryContext = this.buildRecoveryContext();
          if (recoveryContext) {
            message = recoveryContext + message;
            this.debug('Injected recovery context into message');
          }

          await this.ensureSubprocess();
        } else {
          throw subprocessError;
        }
      }

      // Re-register proxy tools when the request_user_input capability flag
      // changed since the last registration (desktop ↔ messaging turn switch).
      // The subprocess marks toolsChanged and recreates its session on next
      // prompt. Must run after ensureSubprocess — `send` drops silently while
      // the subprocess is down (a cold start registers at startup instead).
      this.syncSessionToolRegistration();

      const trimmedMessage = message.trim();
      const compactMatch = trimmedMessage.match(/^\/compact(?:\s+([\s\S]+))?$/i);
      if (compactMatch) {
        const customInstructions = compactMatch[1]?.trim() || undefined;
        const compactResult = await this.requestCompact(customInstructions);
        if (compactResult) {
          yield {
            type: 'info',
            message: `Compacted context to fit within limits (from ~${compactResult.tokensBefore.toLocaleString()} tokens)`,
          };
        } else {
          yield { type: 'info', message: 'Compacted context to fit within limits' };
        }
        yield { type: 'complete' };
        return;
      }

      // Build system prompt
      // POO-205 C7b (P1-5): an enterprise session never discovers personal
      // AGENTS.md/CLAUDE.md files — the working-directory context prompt
      // keys off this argument, so it reads as absent.
      // POO-350 U3: the per-turn on-demand gate is resolved ONCE here — the
      // compact system-prompt variant, the <tool_catalog>/<skill_catalog>
      // blocks and the activeSessionTools header all key off the same value.
      // When false the compact flag stays off and the prompt is byte-for-byte
      // the default variant.
      const onDemandActive = this.isOnDemandContextActive();
      const baseSystemPrompt = getSystemPrompt(
        // POO-487 (staging E2E IDNC-07, 2026-12-23): the pinned preferences
        // MUST ride in here — passing `undefined` fell back to
        // formatPreferencesForPrompt() with NO identityName, so the Name line
        // (current conversation space's name) never reached the Pi backend's
        // system prompt and the model answered "I don't know your name".
        // promptBuilder.formatPreferences() pins on first call (session
        // consistency after compaction) and resolves the identity seam.
        this.promptBuilder.formatPreferences(),
        this.config.debugMode,
        this.config.workspace.rootPath,
        this.isEnterpriseSession() ? undefined : this.config.session?.workingDirectory,
        this.config.systemPromptPreset,
        'Polo AI Backend', // backendName
        getCoAuthorPreference(), // respect user's includeCoAuthoredBy preference (#576)
        // POO-350 U3: default off — Claude passes nothing at all.
        // POO-503: the 项目自动任务 section rides the SAME delegation-facade
        // fact as the automations_* tool visibility — no facade, no guidance.
        {
          compact: onDemandActive,
          projectAutomations: sessionAllowsProjectAutomations(this.config.session?.id || ''),
          // POO-260 U-C6: the memory guide section — same session-scoped
          // channel fact (未登录窗口/关闭态 keeps the legacy guide).
          memoryGuide: sessionMemoryChannelActive(this.config.session?.id || ''),
        }
      );
      // POO-196 R3 P12-5: project context metadata rides EVERY turn of a
      // project-bound session (first and resumed alike) — on the system side,
      // never as a fabricated user message. POO-205 C7a (R12): the session
      // layer re-proves membership per send and may push a fresher
      // admin-proven snapshot; the override shadows the config snapshot so
      // instruction edits take effect on THIS turn.
      const systemPrompt = this.buildTurnSystemPrompt(baseSystemPrompt);

      // Build context from sources.
      // POO-351: when the contextStablePrefix switch is on, the Pi backend
      // keeps its prompt prefix byte-stable across user turns — the source
      // introduction list never disappears (no `New:` grouping) and the date
      // line is date-only — so the provider prompt cache keeps hitting at
      // every turn start. The shared functions never read config; the flags
      // are passed here as explicit arguments.
      const stablePrefix = getContextStablePrefixEnabled();
      const sourceContext = this.sourceManager.formatSourceState(stablePrefix);

      const promptModeDiagnostics = getPermissionModeDiagnostics(this._sessionId)
      this.debug(
        `[ModeSnapshot] sessionId=${this._sessionId} chatPrompt mode=${promptModeDiagnostics.permissionMode} ` +
        `modeVersion=${promptModeDiagnostics.modeVersion} changedBy=${promptModeDiagnostics.lastChangedBy} changedAt=${promptModeDiagnostics.lastChangedAt}`
      )

      // POO-349 U2b: the per-turn on-demand gating. Mention preloading scans
      // ONLY the current turn's user text plus the explicitly triggered skill
      // directive / inlined skill bodies — BaseAgent.chat passes exactly those
      // texts as `options.mentionScanTexts`; the assembled `message` also
      // carries system-injected blocks (<native_skill_discovery> advertises
      // bundled Skills whose descriptions name render_ui / generate_app, and
      // branch seed / transfer / recovery blocks replay past transcript) that
      // must NEVER preload tools on their own. Each text is additionally
      // stripped defensively (extractPreloadScannableText). When the flow is
      // inactive, `activeSessionTools` stays undefined (absent key on the
      // prompt message → subprocess clears the registry to unset) and no
      // catalog is injected — the request path stays byte-for-byte as before.
      // POO-357 Step 3b: dispatcher mode (`isUseToolDispatcherActive`) swaps
      // the bookkeeping INSIDE this same gate — the header freezes to the
      // resident set, mention hits record schema delivery instead of header
      // activation, the catalog gets the dispatcher wording plus the stable
      // <dispatcher_instructions> (spike GO_V1), and delivered schemas ride a
      // per-turn <preloaded_tool_schemas> user-message block instead of the
      // <active_tools> hint.
      let onDemandCatalogBlock = '';
      let onDemandDispatcherInstructionsBlock = '';
      let onDemandSkillCatalogBlock = '';
      let onDemandPreloadedSchemasBlock = '';
      let promptActiveSessionTools: string[] | undefined;
      let onDemandActiveToolsHint = '';
      if (onDemandActive) {
        // POO-350 U3: snapshot THIS turn's available skills (from
        // BaseAgent.chat) for the load_tools({ skills }) lookup, and build the
        // stable slug-sorted <skill_catalog> block for the system prompt's
        // stable-prefix region — it replaces the legacy per-turn
        // <native_skill_discovery> message block, which BaseAgent.chat no
        // longer assembles on this path.
        this._currentTurnSkills = [...(options?.onDemandSkills ?? [])];
        const currentTurnLocalSkillsAllowed = options?.onDemandLocalSkillsAllowed ?? false;
        onDemandSkillCatalogBlock = formatStableSkillCatalog(this._currentTurnSkills, currentTurnLocalSkillsAllowed);
        const eligibleDefs = this.buildSessionToolDefs();
        const eligibleNameSet = new Set(eligibleDefs.map(def => def.name));
        // 2. Mention preload: scan the scannable turn texts for catalog tool
        //    names. catalogBareNames is sorted in the same stable code-point
        //    order as buildToolCatalog (review item 8) so hits return in
        //    catalog order regardless of the defs' registration order.
        //    POO-357 Step 3b: in dispatcher mode a mention records the tool's
        //    inline schema delivery (the header never changes); in native mode
        //    it appends the tool to the session's loaded header set (order
        //    preserving).
        const rawScanTexts: readonly string[] = options?.mentionScanTexts?.length
          ? [...options.mentionScanTexts]
          : [message];
        const scanTexts = rawScanTexts
          .map(text => extractPreloadScannableText(text))
          .filter(text => text.length > 0);
        const catalogBareNames = eligibleDefs
          // POO-356 Step 3a: the full resident set (incl. use_tool) is never
          // scannable for mention preloading — mentioning "use_tool" must not
          // preload anything.
          .filter(def => !isOnDemandResidentBareName(def.name.slice(SESSION_TOOL_NAME_PREFIX.length)))
          .map(def => def.name.slice(SESSION_TOOL_NAME_PREFIX.length))
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const canonical of extractMentionedSessionTools(scanTexts, catalogBareNames)) {
          this.recordMentionedSessionToolHit(canonical);
        }
        // 3. This turn's header set: dispatcher mode returns ONLY the frozen
        //    resident set; native mode returns resident core + everything
        //    loaded that is STILL eligible this turn (revoked capabilities
        //    drop out at send time; the loaded set itself is kept for later
        //    turns).
        promptActiveSessionTools = this.computeTurnActiveSessionTools(eligibleNameSet, this.allowRequestUserInput);
        // 4. The <tool_catalog> index block rides the system prompt — with
        //    the dispatcher wording plus the stable <dispatcher_instructions>
        //    beside it when the fixed-header dispatcher is active (both sit
        //    BEFORE the volatile contextParts below).
        // POO-590: the catalog source and the exposure counter share ONE tool
        // set — derived from the SAME eligibleDefs snapshot this turn already
        // built (P3-7 review: no second buildSessionToolDefs() call), minus
        // the resident core via the ONE shared derivation, the same filter
        // buildToolCatalog applies internally, so what is counted is
        // byte-identical to what actually appears in the system prompt's
        // <tool_catalog> (the resident three — load_tools / use_tool /
        // request_user_input — never appear here).
        const catalogTools = PiAgent.catalogToolsFromEligibleDefs(eligibleDefs);
        onDemandCatalogBlock = buildToolCatalog(
          catalogTools,
          this.isUseToolDispatcherActive() ? { mode: 'dispatcher' } : undefined,
        );
        // POO-590: exposure — once per send per tool that ACTUALLY appears in
        // this turn's catalog. Every chatImpl send counts (replays and re-
        // entries included; native already-loaded tools stay exposed every
        // turn).
        this.recordCatalogExposure(onDemandCatalogBlock, catalogTools);
        onDemandDispatcherInstructionsBlock = this.isUseToolDispatcherActive()
          ? this.buildDispatcherInstructionsBlock(eligibleNameSet)
          : '';
        onDemandPreloadedSchemasBlock = this.isUseToolDispatcherActive()
          ? this.buildTurnPreloadedSchemasBlock(catalogBareNames, eligibleDefs)
          : '';
        // 5. POO-349 CTX-04 follow-up: name, per turn, the on-demand tools
        //    that are ALREADY in this turn's header (see formatActiveToolsHint).
        //    Dispatcher mode never emits this hint (computeTurnActiveToolsHint
        //    returns '' there — <preloaded_tool_schemas> carries the call
        //    instructions instead).
        onDemandActiveToolsHint = this.computeTurnActiveToolsHint(promptActiveSessionTools);
      } else {
        // POO-350 U3: the flow turned off — no skill snapshot is kept, so a
        // stale turn's skills can never answer a later lookup.
        this._currentTurnSkills = null;
      }

      // Build context parts using centralized PromptBuilder
      // POO-380: both <session_state> folder paths follow the session's ACTUAL
      // store directory (resolveSessionDir()) — a project session's legacy
      // `{workspace}/sessions/{id}` layout doesn't exist, and an unoverridden
      // dataFolderPath used to send the model there. Without a store dir the
      // legacy composition is byte-for-byte unchanged.
      const sessionDir = this.resolveSessionDir();
      const contextParts = this.promptBuilder.buildContextParts(
        {
          plansFolderPath: sessionDir
            ? join(sessionDir, 'plans')
            : this.sessionStorage.getPlansPath(this.config.workspace.rootPath, this._sessionId),
          dataFolderPath: sessionDir
            ? join(sessionDir, 'data')
            : this.sessionStorage.getDataPath(this.config.workspace.rootPath, this._sessionId),
        },
        sourceContext,
        stablePrefix ? { datePrecision: 'day' } : undefined
      );

      // Process attachments
      const attachmentParts: string[] = [];
      const images: Array<{ type: string; data: string; mimeType: string }> = [];
      for (const att of attachments || []) {
        if (att.type === 'folder') {
          // POO-330 (D2): folders ride by POSITION only — a distinct two-line
          // block, no copy, no bytes (attachment-prompt-lines.ts).
          const folderLines = attachmentPromptLines(att);
          if (folderLines) attachmentParts.push(folderLines);
        } else if (att.mimeType?.startsWith('image/') && att.base64) {
          images.push({
            type: 'image',
            data: att.base64,
            mimeType: att.mimeType,
          });
        } else if (att.mimeType?.startsWith('image/') && (att.storedPath || att.path)) {
          attachmentParts.push(`[Attached image: ${att.name}]\n[Stored at: ${att.storedPath || att.path}]`);
        } else if (att.mimeType === 'application/pdf' && att.storedPath) {
          attachmentParts.push(`[Attached PDF: ${att.name}]\n[Stored at: ${att.storedPath}]`);
        } else if (att.storedPath) {
          const pathInfo = attachmentPromptLines(att);
          if (pathInfo) attachmentParts.push(pathInfo);
        }
      }

      // For Pi, context parts go into the system prompt (not the user message).
      // Unlike Claude, other LLMs behind Pi don't know to ignore inline context
      // blocks and will echo <session_state>, <sources>, etc. back in their response.
      // POO-349 U2b (review item 3): the <tool_catalog> on-demand index rides
      // the STABLE PREFIX region — directly after the base systemPrompt and
      // BEFORE the volatile contextParts (date line / <session_state> /
      // <sources>), so ANY context change between turns keeps the catalog
      // inside the stable prefix instead of pushing it into the
      // invalidation zone behind the shifting parts. Empty string filtered
      // out — inactive turns assemble byte-for-byte as before.
      // POO-350 U3: the stable <skill_catalog> rides the SAME stable-prefix
      // region (after <tool_catalog>, still before the volatile parts); it is
      // slug-sorted and byte-stable across turns while the skill set is
      // unchanged. Inactive turns carry no block at all.
      // POO-357 Step 3b: dispatcher mode adds the stable
      // <dispatcher_instructions> right beside the catalog (same order as the
      // spike's validated assembly: instructions BEFORE the catalog, both in
      // the stable prefix). Never emitted outside dispatcher mode.
      const fullSystemPrompt = [
        systemPrompt,
        onDemandDispatcherInstructionsBlock,
        onDemandCatalogBlock,
        onDemandSkillCatalogBlock,
        ...contextParts,
      ].filter(Boolean).join('\n\n');

      // User message: attachments + the actual message
      // (skill read directive is already prepended to message by BaseAgent.chat()).
      // POO-349 CTX-04 follow-up: the <active_tools> hint rides LAST — it is
      // this turn's new bytes only, so the stable prefix and every earlier
      // message keep their cache.
      // POO-357 Step 3b: dispatcher mode appends the per-turn
      // <preloaded_tool_schemas> block at the very END instead (the hint stays
      // empty there); both trailing parts contribute zero bytes when empty.
      const userMessage = buildTurnUserMessage(attachmentParts, message, onDemandActiveToolsHint, onDemandPreloadedSchemasBlock);

      // Send prompt to subprocess
      const turnId = `turn-${++this.rpcIdCounter}`;
      this.send({
        type: 'prompt',
        id: turnId,
        canonicalTurnId: originalCanonicalTurnId,
        message: userMessage,
        systemPrompt: fullSystemPrompt,
        images: images.length > 0 ? images : undefined,
        // POO-349 U2b: present only when the on-demand flow is active — the
        // absent key is what clears the subprocess registry back to unset.
        ...(promptActiveSessionTools ? { activeSessionTools: promptActiveSessionTools } : {}),
        // POO-568 review P1-3: the operational compaction-automation switch
        // rides EVERY prompt (read live from the admin-synced config here) —
        // the init value is only the worker's seed, and a mid-run admin flip
        // must take effect on the worker's next request.
        compactionAutomation: getAdminCompactionAutomation(),
        // POO-481 (plan §4): the plan hand-off rides as its own protocol
        // field — it must never touch the user message bytes, so sessions
        // without `planTurn` (and no-plan conversations) send exactly the
        // v0.91.0 request shape. Forwarded verbatim (plan: 原样转发).
        ...(options?.planTurn !== undefined ? { plan: options.planTurn } : {}),
        // POO-569 B2: the approved-plan contextPin (D6) — its own protocol
        // field, same discipline; the worker validates the path and reads the
        // file. Absent key = sessions without an approved plan send the exact
        // pre-B2 shape.
        ...(options?.contextPin !== undefined ? { contextPin: options.contextPin } : {}),
        // POO-570 C1 review P1-7: the user's ORIGINAL text rides its own
        // protocol field when hidden frames were appended to the effective
        // message — the worker's key-requirements gatherer needs the user's
        // own words, not the framed form. Absent key = no frames rode.
        ...(options?.rawUserText !== undefined ? { rawUserText: options.rawUserText } : {}),
      });
      // POO-479 unit 4 (plan Q6): the no-motion watchdog in SessionManager
      // arms from HERE — after the prompt is written to the subprocess.
      // The worker itself may wedge without emitting anything, so the
      // fallback timer lives in the main process; one per turn, disarmed by
      // the first subsequent event, PERMANENTLY by the worker's `started`
      // signal (plan §7 ruling ⑦ — the first model request issued), or the
      // turn's end.
      this.eventQueue.enqueue({ type: 'prompt_dispatched' });
      // The subprocess turn handle is live (state reset done, prompt sent) —
      // the turn is genuinely abortable from here (chat-start reservation
      // signal).
      this.signalTurnQueryLive();

      // Yield events as they arrive. The source-activation drain controller
      // captures a pending restart on the first triggering tool_result and
      // drains sibling tool_results from the same parallel-tool batch before
      // firing `source_activated` + `forceAbort` — Pi's subprocess only picks
      // up new proxy tools on the next handlePrompt, so the restart is needed
      // here too. Without the drain, sibling tool_results from parallel
      // source_test calls are lost (#790).
      const sourceActivationDrain = new SourceActivationDrainController('fire-on-non-tool-result');
      for await (const event of this.eventQueue.drain()) {
        // Pre-yield check: when we're past capture and the incoming event is
        // not a tool_result, fire BEFORE yielding it (the event belongs to
        // the about-to-be-aborted next turn — letting it through would leak
        // a fragment of the cancelled response into the session journal).
        const preFire = sourceActivationDrain.shouldFireBeforeEvent(event);
        if (preFire) {
          this.debug(`source_test activated "${preFire.sourceSlug}", drained sibling tool_results, restarting turn`);
          yield preFire;
          this.forceAbort(AbortReason.SourceActivated);
          return;
        }

        // POO-481 U5 (plan §4): the worker's independent plan verification
        // request passes THROUGH to the SessionManager's chat loop — the
        // real verification query runs there and answers via respondPlanVerify.
        // This layer must not answer it (a fail-fast ok:false here reads as a
        // verification ERROR on the worker and pollutes the list); the event
        // stays internal — never forwarded to the renderer.

        if (sourceActivationDrain.observe(event, () => this.consumePendingSourceActivationRestart())) {
          yield event;
          continue;
        }

        yield event;
      }

      // Stream-end fallback: queue drained naturally with a captured restart
      // still pending. Fire and return (no further events expected).
      const sourceActivationFireAtEnd = sourceActivationDrain.shouldFireAtBoundary();
      if (sourceActivationFireAtEnd) {
        this.debug(`source_test activated "${sourceActivationFireAtEnd.sourceSlug}", stream ended with pending restart, restarting turn`);
        yield sourceActivationFireAtEnd;
        this.forceAbort(AbortReason.SourceActivated);
        return;
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('abort')) {
        if (this.abortReason === AbortReason.PlanSubmitted) {
          return;
        }
        if (this.abortReason === AbortReason.AuthRequest) {
          return;
        }
        return;
      }

      const errorObj = error instanceof Error ? error : new Error(String(error));
      const typedError = this.parsePiError(errorObj);

      if (typedError.code !== 'unknown_error') {
        yield { type: 'typed_error', error: typedError };
      } else {
        yield { type: 'error', message: errorObj.message };
      }

      yield { type: 'complete' };
    } finally {
      this._currentTurnSkills = null;
      this._isProcessing = false;
    }
  }

  // ============================================================
  // Permission Handling
  // ============================================================

  /**
   * Respond to a pending permission request.
   * Permission checking now happens in the main process, so this resolves locally.
   *
   * POO-425 (rule 14): Pi previously dropped `alwaysAllow` for every
   * non-folder type; the answer now lands through the shared
   * `applyPermissionDecision`, exactly like Claude.
   */
  respondToPermission(
    requestId: string,
    allowed: boolean,
    alwaysAllow?: boolean,
    options?: import('../protocol/dto.ts').PermissionResponseOptions,
  ): void {
    const pending = this.pendingPermissions.get(requestId);
    if (pending) {
      this.pendingPermissions.delete(requestId);
      const decisionInput: ApplyPermissionDecisionInput = {
        allowed,
        alwaysAllow: alwaysAllow ?? false,
        ...(options !== undefined ? { options } : {}),
        promptType: pending.promptType,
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
    }
  }

  // ============================================================
  // Model Forwarding
  // ============================================================

  async updateRuntimeConfig(update: BackendRuntimeUpdate): Promise<boolean> {
    const previousModel = this.getModel();
    const previousRuntime = getBackendRuntime(this.config);

    this.config = {
      ...this.config,
      providerType: update.providerType ?? this.config.providerType,
      authType: update.authType ?? this.config.authType,
      model: update.model,
      runtime: {
        ...previousRuntime,
        ...(update.runtime ?? {}),
      },
    };
    this._model = update.model;

    if (this.sessionStorage.owner === 'cli' && this.invocationCredentialProxy) {
      const runtime = getBackendRuntime(this.config);
      const piAuth = await this.getPiAuth();
      const legacyApiKey = !piAuth && !runtime.customEndpoint ? await this.getApiKey() : undefined;
      await this.configureInvocationCredentialProxy(piAuth, legacyApiKey, runtime);
    }

    if (!this.subprocess) {
      this.debug(`Runtime config updated locally (no subprocess): ${previousModel} → ${update.model}`);
      return true;
    }

    const updated = await this.requestRuntimeConfigUpdate({
      ...update,
      providerType: this.config.providerType,
      authType: this.config.authType,
      runtime: getBackendRuntime(this.config),
    });
    this.debug(`Runtime config refreshed in subprocess: ${previousModel} → ${update.model}`);
    // POO-349 U2b: a runtime update can flip the current model's interceptor
    // support (custom endpoint api / provider change) — re-register the
    // session toolset when includeLoadTools drifted.
    this.syncSessionToolRegistration();
    return updated;
  }

  override setModel(model: string): void {
    const previousModel = this.getModel();
    super.setModel(model);
    // Forward to subprocess so it uses the new model on next turn
    if (this.subprocess) {
      this.debug(`Forwarding model change to subprocess: ${previousModel} → ${model}`);
      this.send({ type: 'set_model', model });
      // POO-349 U2b: switching models can move between an interceptor-
      // supported API and an unsupported one (Google/Bedrock ↔ supported) —
      // re-register the session toolset when includeLoadTools drifted.
      // Guarded by the subprocess check above: while the subprocess is down
      // the cold-start registration picks up the new state anyway.
      this.syncSessionToolRegistration();
    } else {
      this.debug(`Model updated but no subprocess to forward to: ${previousModel} → ${model}`);
    }
  }

  override setThinkingLevel(level: ThinkingLevel): void {
    const previousLevel = this.getThinkingLevel();
    super.setThinkingLevel(level);
    // Forward to subprocess so it uses the new thinking level on next turn
    if (this.subprocess) {
      this.debug(`Forwarding thinking level change to subprocess: ${previousLevel} → ${level}`);
      this.send({ type: 'set_thinking_level', level });
    } else {
      this.debug(`Thinking level updated but no subprocess to forward to: ${previousLevel} → ${level}`);
    }
  }

  // ============================================================
  // Source / MCP Integration
  // ============================================================

  override async setSourceServers(
    mcpServers: Record<string, SdkMcpServerConfig>,
    apiServers: Record<string, unknown>,
    intendedSlugs?: string[]
  ): Promise<void> {
    if (this.managedFileOnly) return;
    // BaseAgent.setSourceServers() handles:
    //   1. SourceManager state tracking (active slugs)
    //   2. McpClientPool sync (connecting/disconnecting MCP + API sources)
    await super.setSourceServers(mcpServers, apiServers, intendedSlugs);

    // Register pool's proxy tool defs with subprocess so the model can call them.
    this.registerPoolToolsWithSubprocess();
  }

  // ============================================================
  // Lifecycle
  // ============================================================

  isProcessing(): boolean {
    return this._isProcessing;
  }

  /**
   * POO-247: the runtime is unhealthy once the subprocess died on its own
   * (exit/error events). The session layer rebuilds the agent instead of
   * sending the next prompt into a dead worker.
   */
  isRuntimeHealthy(): boolean {
    return !this.unexpectedSubprocessExit;
  }

  async abort(reason?: string): Promise<void> {
    // Fire Stop hook event (fire-and-forget)
    this.emitAutomationEvent('Stop', { hook_event_name: 'Stop' });

    // POO-502 r3 (P1): abort() is the user-stop path (no reason = user stop;
    // AbortReason.UserStop likewise). Undelivered steers clear silently — the
    // session layer restores their texts; no report, no auto re-queue.
    this.suppressSteerReports = reason === undefined || reason === AbortReason.UserStop;

    // Deny all pending permissions
    for (const [, pending] of this.pendingPermissions) {
      pending.resolve(false);
    }
    this.pendingPermissions.clear();

    // POO-533 (FR-05/FR-13): a stop takes every in-flight brain with it —
    // cancelled brains settle locally (no delegate_result from the worker),
    // completed parts stay.
    this.cancelAllDelegates(reason ? `agent aborted: ${reason}` : 'agent aborted');

    // Send abort to subprocess
    this.send({ type: 'abort', canonicalTurnId: this.getCanonicalTurnId() });
    // POO-502: retire never-acked steers before the queue closes (suppressed
    // on a user stop — see flushPendingSteerAcksAsUndelivered).
    this.flushPendingSteerAcksAsUndelivered();
    this.eventQueue.complete();

    // Clear bridge cache for this interrupted turn.
    this.preToolMetadataByCallId.clear();
  }

  forceAbort(reason: AbortReason): void {
    // Fire Stop hook event (fire-and-forget)
    this.emitAutomationEvent('Stop', { hook_event_name: 'Stop' });

    this.abortReason = reason;
    this._isProcessing = false;

    // Reject all pending permissions
    for (const [, pending] of this.pendingPermissions) {
      pending.resolve(false);
    }
    this.pendingPermissions.clear();

    // Reject all pending tool executions
    for (const [, pending] of this.pendingToolExecutions) {
      pending.reject(new Error(`Force aborted: ${reason}`));
    }
    this.pendingToolExecutions.clear();

    // POO-533: a forced abort cancels every in-flight brain too (redirects
    // and teardowns follow the same settlement path as a user stop).
    this.cancelAllDelegates(`force aborted: ${reason}`);

    // Signal turn complete to wake up any waiting consumers
    // POO-502 r3 (P1): a USER stop clears the steer registry silently (no
    // report, no auto re-queue — the session layer restores the texts);
    // Redirect and handoff reasons keep reporting.
    this.suppressSteerReports = reason === AbortReason.UserStop;
    this.flushPendingSteerAcksAsUndelivered();
    this.eventQueue.complete();

    // Clear bridge cache for aborted turn.
    this.preToolMetadataByCallId.clear();

    // For PlanSubmitted and AuthRequest, just interrupt the turn
    if (reason === AbortReason.PlanSubmitted || reason === AbortReason.AuthRequest) {
      return;
    }

    // For other reasons, send abort to subprocess
    this.send({ type: 'abort', canonicalTurnId: this.getCanonicalTurnId() });
  }

  /**
   * Redirect mid-stream via Pi SDK's steer().
   * Delivers the message after the current tool finishes, skips remaining
   * queued tools, and continues with full context intact.
   * Events flow through the existing generator — no abort needed.
   *
   * POO-502: the steer carries an id and the worker acknowledges it
   * (`steer_ack`); delivery is now confirmed instead of assumed. A closed
   * input stream returns false WITHOUT the abort fallback — the write would
   * silently no-op while the abort adds a stray Stop event; the child exits
   * on its closed stdin and the turn ends on its own.
   */
  override redirect(message: string): boolean {
    if (!this._isProcessing || !this.subprocess) {
      // Not streaming or no subprocess — fall back to abort
      this.forceAbort(AbortReason.Redirect);
      return false;
    }
    if (!this.subprocess.stdin?.writable) {
      this.debug('Cannot steer mid-stream: subprocess stdin not writable');
      return false;
    }
    const steerId = `steer-${++this.rpcIdCounter}`;
    this.pendingSteerAcks.set(steerId, message);
    this.debug(`Steering mid-stream (${steerId}): "${message.slice(0, 100)}"`);
    this.send({ type: 'steer', id: steerId, message });
    return true;
  }

  // ============================================================
  // Session ID overrides — Pi maintains its own subprocess session id
  // ============================================================

  override getSessionId(): string | null {
    return this.piSessionId;
  }

  override setSessionId(sessionId: string | null): void {
    this.piSessionId = sessionId;
  }

  override setWorkspace(workspace: Workspace): void {
    super.setWorkspace(workspace);
    this.piSessionId = null;
    this._sessionToolContext = null;
    this.killSubprocess();
  }

  override clearHistory(): void {
    this.piSessionId = null;
    this.killSubprocess();
    super.clearHistory();
    this.debug('History cleared - next chat will start new subprocess');
  }

  destroy(): void {
    this.stopConfigWatcher();

    // R48: session-scoped callback/guard registration is ID-WIDE state owned
    // by the SessionManager's lifecycle coordination — a backend disposal
    // must never unconditionally delete it. Same-id successors (replacement
    // owners) register their own guarded record; the SessionManager removes
    // registrations via its owner-aware compare-and-unregister.

    this._sessionToolContext = null;
    // Pool clients are owned by the main process — don't close them here.
    this.killSubprocess();
    const credentialProxy = this.invocationCredentialProxy;
    this.invocationCredentialProxy = null;
    void credentialProxy?.close();
    super.destroy();
    this.debug('PiAgent destroyed');
  }

  async disposeForRestart(): Promise<void> {
    this.stopConfigWatcher();

    this._sessionToolContext = null;
    await this.killSubprocessGracefully();
    const credentialProxy = this.invocationCredentialProxy;
    this.invocationCredentialProxy = null;
    await credentialProxy?.close();
    super.destroy();
    this.debug('PiAgent disposed for restart');
  }

  /**
   * Reconnect by killing subprocess -- next chat() will spawn fresh.
   */
  async reconnect(): Promise<void> {
    this.killSubprocess();
    this.debug('PiAgent reconnected (subprocess will be respawned on next chat)');
  }

  /**
   * Gracefully stop the subprocess and wait briefly for the child to exit.
   * Used before an idle runtime restart so we don't leave transient children behind.
   */
  private async killSubprocessGracefully(timeoutMs = 2_000): Promise<void> {
    const child = this.subprocess;
    if (!child) {
      this.killSubprocess();
      return;
    }

    const pid = child.pid;
    const waitForExit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      if (child.exitCode !== null || child.signalCode) {
        resolve({ code: child.exitCode, signal: child.signalCode });
        return;
      }
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });

    // POO-438 (re-review must-fix 1): mark the teardown BEFORE the signal —
    // same ordering as the intentional-kill registration below. The child's
    // exit handler settles a pending handshake, and it beats this method's
    // own continuation: the generation must already be bumped when the
    // spawnSubprocess catch decides between "clean up and rethrow" and
    // "cold-start a replacement".
    this.subprocessTeardownGeneration++;
    try {
      this.send({ type: 'shutdown' });
    } catch {
      // stdin may already be closed
    }

    // POO-247 review: mark the child as intentionally killed BEFORE the signal
    // so its exit event is classified as a planned teardown, not a self-death.
    this.intentionallyKilledChildren.add(child);
    child.kill('SIGTERM');
    let result = await Promise.race([
      waitForExit,
      new Promise<null>(resolve => setTimeout(() => resolve(null), timeoutMs)),
    ]);

    if (!result && this.subprocess === child) {
      this.debug(`Pi subprocess ${pid ?? '(unknown pid)'} did not exit after ${timeoutMs}ms; sending SIGKILL`);
      child.kill('SIGKILL');
      result = await Promise.race([
        waitForExit,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 1_000)),
      ]);
    }

    if (this.readline) {
      this.readline.close();
      this.readline = null;
    }
    if (this.subprocess === child) {
      this.subprocess = null;
    }
    // POO-438 (review medium): a teardown during the handshake settles it —
    // a concurrent `spawnSubprocess` awaiter fails fast instead of hanging.
    this.dropPendingSubprocessReady('Pi subprocess stopped during init handshake');
    this.preToolMetadataByCallId.clear();

    if (result) {
      this.debug(`Pi subprocess ${pid ?? '(unknown pid)'} stopped for restart: code=${result.code}, signal=${result.signal}`);
    } else {
      this.debug(`Pi subprocess ${pid ?? '(unknown pid)'} stop timed out after SIGKILL`);
    }
  }

  /**
   * Kill the subprocess and clean up resources.
   */
  private killSubprocess(): void {
    // POO-438 (re-review must-fix 1): mark the teardown FIRST (mirrors the
    // intentional-kill registration below) so a handshake that fails BECAUSE
    // of it is never answered with a cold restart — the generation snapshot
    // in spawnSubprocess sees the change in the failure handler.
    this.subprocessTeardownGeneration++;
    if (this.readline) {
      this.readline.close();
      this.readline = null;
    }

    if (this.subprocess) {
      // Try graceful shutdown first
      try {
        this.send({ type: 'shutdown' });
      } catch {
        // stdin may already be closed
      }
      // POO-247 review: register BEFORE the SIGTERM so the child's exit event
      // (which may arrive while a NEW subprocess is already spawned) is
      // classified as an intentional teardown.
      this.intentionallyKilledChildren.add(this.subprocess);
      this.subprocess.kill('SIGTERM');
      this.subprocess = null;
    }

    // POO-438 (review medium): settle a pending handshake on teardown too.
    this.dropPendingSubprocessReady('Pi subprocess torn down during init handshake');
    this.preToolMetadataByCallId.clear();
  }

  // ============================================================
  // Mini Completion (for title generation + summarization)
  // ============================================================

  /**
   * Run a simple text completion via the subprocess.
   * Sends a mini_completion request and waits for the result.
   */
  async runMiniCompletion(
    prompt: string,
    opts?: {
      thinkingLevel?: ThinkingLevel
      onUsage?: (usage: { model?: string; usage?: Record<string, number>; cost?: number | null; pricingEstimated?: boolean } | null) => void
    },
  ): Promise<string | null> {
    // If subprocess isn't running, spawn it
    await this.ensureSubprocess();

    const id = `mini-${++this.rpcIdCounter}`;
    const resultPromise = new Promise<string | null>((resolve, reject) => {
      this.pendingMiniCompletions.set(id, { resolve, reject });
    });

    // R2 B5: the escalated tier rides the CONNECTION DEFAULT model (this
    // session's runtime model — NOT the mini model) at a REAL thinking
    // level; without the option the wire request stays exactly as before
    // (subprocess picks the mini model, thinking pinned off).
    const escalated = opts?.thinkingLevel !== undefined && opts.thinkingLevel !== 'off';
    const escalatedModel = escalated
      ? (this._model || this.config.model || undefined)
      : undefined;
    this.send({
      type: 'mini_completion',
      id,
      prompt,
      ...(escalatedModel !== undefined ? { model: escalatedModel } : {}),
      ...(escalated ? { thinkingLevel: opts!.thinkingLevel! } : {}),
    });

    // Keep this aligned with the subprocess-side queryLlm timeout.
    const timeout = new Promise<string | null>((resolve) => {
      setTimeout(() => {
        if (this.pendingMiniCompletions.has(id)) {
          this.pendingMiniCompletions.delete(id);
          this.debug(`[runMiniCompletion] Timed out after ${LLM_QUERY_TIMEOUT_MS / 1000}s`);
          resolve(null);
        }
      }, LLM_QUERY_TIMEOUT_MS);
    });

    const text = await Promise.race([resultPromise, timeout]);
    this.debug(`[runMiniCompletion] Result: ${text ? `"${text.slice(0, 200)}"` : 'null'}`);
    // P1-3（裁决④）：pi 子进程的 mini_completion 通道当前不回传用量——显式
    // 回 null（D13：调用方落 costSource:'unavailable'，禁止字段缺失）。
    try {
      opts?.onUsage?.(null);
    } catch {
      // 用量回调失败不影响补全结果。
    }
    return text;
  }

  /**
   * Execute an LLM query via the subprocess.
   * Used by session-scoped tool callbacks (call_llm).
   *
   * Sends the full LLMQueryRequest over the `llm_query` RPC so the subprocess's
   * model-aware queryLlm() can honor `request.model`, `request.systemPrompt`,
   * and (transitively via buildCallLlmRequest) `request.outputSchema`.
   * See packages/shared/CLAUDE.md → "queryLlm backend contract" and
   * packages/pi-agent-server/src/index.ts → handleLlmQuery for the invariant.
   */
  async queryLlm(request: LLMQueryRequest, options?: LLMQueryOptions): Promise<LLMQueryResult> {
    this.debug('[PiAgent.queryLlm] Starting');

    if (options?.signal?.aborted) {
      throw new Error('queryLlm aborted before start');
    }

    await this.ensureSubprocess();

    const id = `llm-${++this.rpcIdCounter}`;
    const resultPromise = new Promise<LLMQueryResult>((resolve, reject) => {
      this.pendingLlmQueries.set(id, { resolve, reject });
    });

    const cancelLocally = (reason: string) => {
      // The subprocess-side entry is cancelled by the explicit `llm_query_cancel`
      // message; this side settles the local pending promise so no caller is
      // left hanging on an entry the result message will never match.
      this.pendingLlmQueryCancellers.delete(id);
      const pending = this.pendingLlmQueries.get(id);
      if (pending) {
        this.pendingLlmQueries.delete(id);
        pending.reject(new Error(`queryLlm cancelled: ${reason}`));
      }
    };

    let onAbort: (() => void) | undefined;
    if (options?.signal) {
      onAbort = () => {
        try {
          this.send({ type: 'llm_query_cancel', id });
        } catch (error) {
          this.debug(`[PiAgent.queryLlm] Failed to send llm_query_cancel: ${error}`);
        }
        cancelLocally('aborted');
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    this.pendingLlmQueryCancellers.set(id, () => cancelLocally('aborted'));

    // Keep this aligned with the subprocess-side queryLlm timeout.
    const timeout = new Promise<LLMQueryResult>((_, reject) => {
      setTimeout(() => {
        if (this.pendingLlmQueries.has(id)) {
          this.pendingLlmQueryCancellers.delete(id);
          if (options?.signal) {
            options.signal.removeEventListener('abort', onAbort!);
          }
          this.pendingLlmQueries.delete(id);
          reject(new Error(`queryLlm timed out after ${LLM_QUERY_TIMEOUT_MS / 1000}s`));
        }
      }, LLM_QUERY_TIMEOUT_MS);
    });

    try {
      // The isolation flag rides on the RPC envelope, NOT on LLMQueryRequest —
      // the request shape stays byte-identical for existing consumers.
      // POO-533: thinkingLevel / strictModel ride the envelope the same way
      // (换脑底座；strictModel 取代静默回退，worker 侧如实报型号不换型号).
      this.send({
        type: 'llm_query',
        id,
        request,
        ...(options?.isolation === 'no-tools' ? { isolation: 'no-tools' as const } : {}),
        ...(options?.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
        ...(options?.strictModel ? { strictModel: true } : {}),
      });
      return await Promise.race([resultPromise, timeout]);
    } finally {
      // Settled (result, timeout, abort or subprocess death): drop the local
      // cancellation handle and detach the listener so nothing leaks.
      this.pendingLlmQueryCancellers.delete(id);
      if (options?.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    }
  }

  // ============================================================
  // POO-533 换脑底座 — call_llm 并入（审查高 9：档位解析）
  // ============================================================

  /**
   * call_llm 的档位解析（无手的一次性脑子走 runner 档，缺档按 R1 升把关）。
   * 至少一档已配置时把解析出的具体型号填进 request.model 并带
   * `strictModel: true`（worker 不回退、如实报型号，Q14 同向）；思考档位按
   * 本会话策略（BD-07）。两档都没配时不会被调用（调用点已按 allowDelegate
   * 条件化）。
   */
  private resolveDelegateTierModelForCallLlm(request: LLMQueryRequest): { request: LLMQueryRequest; queryOptions?: LLMQueryOptions } {
    // 审查阻塞 2：**显式点名不改**——`request.model` 存在时原样返回（Plan
    // 「显式点名保持尽量执行、兜底时如实报型号」与 shared queryLlm 契约
    // 「honor request.model」），只在省略型号时按档位解析。
    if (request.model !== undefined) {
      return { request };
    }
    const policy = getAdminDelegatePolicy();
    const resolution = resolveDelegateModel({
      policy,
      input: { tier: 'runner' },
    });
    if (!resolution.ok) {
      // 竞态（策略刚被清空）：回落旧行为（miniModel 快模型）。
      return { request };
    }
    return {
      request: { ...request, model: resolution.modelId },
      queryOptions: {
        strictModel: true,
        // BD-07：思考按策略——call_llm 作为跑腿脑子跟随会话当前档位。
        ...(this.config.thinkingLevel ? { thinkingLevel: this.config.thinkingLevel } : {}),
      },
    };
  }

  // ============================================================
  // POO-533 换脑底座 — worker delegate RPC (run / cancel / tool response)
  // ============================================================

  /**
   * Send one `delegate_run` to the subprocess and await its structured
   * `delegate_result`. The main-process coordinator drives this through
   * BaseAgent.runDelegate; cancellation and crash handling mirror the
   * llm_query tables above. NOTE (H7): a delegate failure NEVER emits a
   * generic `error` event — the coordinator maps whatever happened onto the
   * structured result.
   */
  sendDelegateRun(input: {
    runId: string;
    request: import('./delegate/contract.ts').DelegateRunRequest;
    parentToolUseId: string;
    canonicalTurnId: string;
    onToolRequest: (req: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }) => Promise<{ content: string; isError: boolean }>;
    signal: AbortSignal;
  }): Promise<import('./delegate/contract.ts').DelegateResultMessage['result']> {
    const resultPromise = new Promise<import('./delegate/contract.ts').DelegateResultMessage['result']>((resolve, reject) => {
      this.pendingDelegates.set(input.runId, { resolve, reject, onToolRequest: input.onToolRequest });
    });

    const cancelLocally = (reason: string) => {
      this.pendingDelegateCancellers.delete(input.runId);
      const pending = this.pendingDelegates.get(input.runId);
      if (pending) {
        this.pendingDelegates.delete(input.runId);
        pending.reject(new Error(`delegate cancelled: ${reason}`));
      }
    };

    let onAbort: (() => void) | undefined;
    if (input.signal) {
      onAbort = () => {
        try {
          this.send({ type: 'delegate_cancel', id: input.runId });
        } catch (error) {
          this.debug(`[PiAgent.sendDelegateRun] Failed to send delegate_cancel: ${error}`);
        }
        cancelLocally('aborted');
      };
      input.signal.addEventListener('abort', onAbort, { once: true });
    }
    this.pendingDelegateCancellers.set(input.runId, () => cancelLocally('aborted'));

    // POO-553: the coordinator no longer owns a run timeout (maxRunMs
    // removed with the four hard limits); this side carries NO extra timeout
    // — a settled-or-cancelled guarantee comes from the signal or the
    // worker's delegate_result.
    this.send({
      type: 'delegate_run',
      id: input.runId,
      parentToolUseId: input.parentToolUseId,
      canonicalTurnId: input.canonicalTurnId,
      request: input.request,
    });
    return resultPromise.finally(() => {
      this.pendingDelegateCancellers.delete(input.runId);
      if (input.signal && onAbort) {
        input.signal.removeEventListener('abort', onAbort);
      }
    });
  }

  /** Cancel every in-flight brain (stop propagation, FR-05 / FR-13). */
  cancelAllDelegates(reason: string): void {
    for (const [runId, cancel] of [...this.pendingDelegateCancellers]) {
      try {
        this.send({ type: 'delegate_cancel', id: runId });
      } catch (error) {
        this.debug(`[PiAgent.cancelAllDelegates] Failed to send delegate_cancel: ${error}`);
      }
      cancel(reason);
    }
  }

  /** Subprocess died: reject every in-flight brain (FR-14, no half states). */
  private rejectPendingDelegatesForSubprocessExit(exitReason: string): void {
    for (const [, pending] of this.pendingDelegates) {
      pending.reject(new Error(`Pi subprocess exited unexpectedly (${exitReason})`));
    }
    this.pendingDelegates.clear();
    this.pendingDelegateCancellers.clear();
  }

  /**
   * The worker's brain asked the main process to execute one tool — route it
   * to the coordinator (stamped by the session layer) and answer with
   * `delegate_tool_response`.
   */
  private async handleDelegateToolRequest(msg: { delegateId: string; requestId: string; toolName: string; args: Record<string, unknown> }): Promise<void> {
    let result: { content: string; isError: boolean };
    try {
      // 审查中项 14/20：优先走**发起该 run 的协调器路由**（pending 表里
      // 存着 onToolRequest）；run 不存在/已结算 → 直接拒，绝不到达执行入口。
      const pendingRoute = this.pendingDelegates.get(msg.delegateId)?.onToolRequest
        ?? this.onDelegateToolRequest;
      if (!pendingRoute) {
        result = { content: 'delegate tool execution is not available', isError: true };
      } else {
        result = await pendingRoute(msg);
      }
    } catch (error) {
      result = { content: error instanceof Error ? error.message : String(error), isError: true };
    }
    this.send({ type: 'delegate_tool_response', requestId: msg.requestId, result });
  }

  /**
   * POO-533: execute one whitelisted brain tool on the session's own tool
   * path. The coordinator re-judges the whitelist BEFORE calling this (and
   * emits the sub-activity events), so this is a plain route into the SAME
   * executeSessionTool path the session's own tools use — the capability
   * gates and facades stay authoritative. Non-interactive: a denied call
   * returns an isError result the brain reports in `notes` (PM-02 — no
   * permission cards from a brain).
   */
  async executeDelegateProxyTool(logicalName: string, args: Record<string, unknown>): Promise<{ content: string; isError: boolean }> {
    return this.executeSessionTool(logicalName, args, undefined, { suppressSelfHealPromotion: true });
  }

  // ============================================================
  // Helpers
  // ============================================================

  /**
   * Resolve working directory to an absolute path.
   * BaseAgent stores paths with tilde (~) but Node.js spawn doesn't expand tilde.
   */
  private resolvedCwd(): string {
    // POO-205 C7b (P1-5): an enterprise session spawns its subprocess in its
    // OWN store directory (C5's sessionDirFor) — never in a personal path.
    if (this.isEnterpriseSession()) {
      const sessionDir = this.resolveSessionDir();
      if (sessionDir) return sessionDir;
    }
    const wd = this.workingDirectory;
    if (wd.startsWith('~/')) return join(homedir(), wd.slice(2));
    if (wd === '~') return homedir();
    return wd;
  }

  // ============================================================
  // Error Parsing
  // ============================================================

  /**
   * Parse a Pi error into a typed AgentError.
   */
  private parsePiError(error: Error): AgentError {
    const errorMessage = error.message.toLowerCase();

    // POO-247: LOCAL lifecycle failures must be classified BEFORE every
    // upstream fallback below — the 5xx/'service' branches especially. A dead
    // worker's exit text is a local fact: retrying rebuilds the worker, it
    // does not wait for a remote recovery.
    if (isSessionWorkerExitText(errorMessage)) {
      return sessionWorkerExitedError(error.message);
    }

    // Auth errors
    if (
      errorMessage.includes('api key') ||
      errorMessage.includes('unauthorized') ||
      errorMessage.includes('401') ||
      errorMessage.includes('authentication')
    ) {
      // For OAuth connections, attempt token refresh before giving up
      if (this.config.authType === 'oauth') {
        this.refreshAndPushTokens().catch(err => {
          this.debug(`Token refresh from parsePiError failed: ${err}`);
        });
      }

      return {
        code: 'invalid_api_key',
        title: 'Invalid API Key',
        message: 'Your API key was rejected. Check your credentials in Settings.',
        actions: [
          { key: 's', label: 'Update API key', command: '/settings', action: 'settings' },
        ],
        canRetry: this.config.authType === 'oauth',
        originalError: error.message,
      };
    }

    // Rate limiting
    if (errorMessage.includes('rate') || errorMessage.includes('429')) {
      return {
        code: 'rate_limited',
        title: 'Rate Limited',
        message: 'Too many requests. Please wait a moment before trying again.',
        actions: [
          { key: 'r', label: 'Retry', action: 'retry' },
        ],
        canRetry: true,
        retryDelayMs: 5000,
        originalError: error.message,
      };
    }

    // Service errors
    if (
      errorMessage.includes('500') ||
      errorMessage.includes('502') ||
      errorMessage.includes('503') ||
      errorMessage.includes('service') ||
      errorMessage.includes('overloaded')
    ) {
      return {
        code: 'service_error',
        title: 'Service Error',
        message: 'The AI service is temporarily unavailable. Please try again.',
        actions: [
          { key: 'r', label: 'Retry', action: 'retry' },
        ],
        canRetry: true,
        retryDelayMs: 2000,
        originalError: error.message,
      };
    }

    // Network errors
    if (
      errorMessage.includes('network') ||
      errorMessage.includes('econnrefused') ||
      errorMessage.includes('fetch failed')
    ) {
      return {
        code: 'network_error',
        title: 'Connection Error',
        message: 'Could not connect to the server. Check your internet connection.',
        actions: [
          { key: 'r', label: 'Retry', action: 'retry' },
        ],
        canRetry: true,
        retryDelayMs: 1000,
        originalError: error.message,
      };
    }

    // Fall back to shared error parsing
    return parseError(error);
  }

  // ============================================================
  // Debug
  // ============================================================

  protected override debug(message: string): void {
    this.onDebug?.(`[pi] ${message}`);
  }
}

// Alias for consistency with other backend naming
export { PiAgent as PiBackend };
