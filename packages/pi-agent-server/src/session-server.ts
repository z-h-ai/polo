#!/usr/bin/env node
/**
 * Pi Agent Server
 *
 * Out-of-process Pi agent server communicating via JSONL over stdio.
 * Wraps @mariozechner/pi-coding-agent SDK and communicates with the main
 * Electron process using a line-delimited JSON protocol.
 *
 * The main process spawns this as a child process. All Pi SDK interactions
 * (session creation, prompting, tool execution, permissions) happen here,
 * with events forwarded back to the main process for UI rendering.
 *
 * This design isolates the Pi SDK's ESM + heavy dependencies into a
 * separate process, avoiding bundling issues in the Electron main process.
 */

import { createInterface } from 'node:readline';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { loadSandboxedBundledSkills, managedResources } from './managed-resources.ts';
import {
  APP_SANDBOX_TOOL_UNSUPPORTED,
  MANAGED_TOOL_UNSUPPORTED,
  type ToolExecutionPolicy,
} from '../../shared/src/agent/tool-execution-policy.ts';
import { PromptTurnContexts, createPiPromptEventDrain, type PromptTurnContext } from './prompt-turn-context.ts';
import { createPoloRetrySettingsManager } from './retry-policy.ts';
import { createOutputLimitPolicy, installOutputLimitStream, installMicrocompactStream, type OutputLimitHooks, type OutputLimitPolicy } from './turn-runtime/output-limit.ts';
import { DEFAULT_COMPACTION_RESERVE_TOKENS, createCompactionChain, runCompactionWithDeadline, appendCompactionEvent, branchEntriesOf, consecutiveRapidRefills } from './turn-runtime/compaction.ts';
import { buildRecentFileLines, createReinjectExecutor, keyRequirementsFromEntries, liveKeyRequirementTexts, readPlanWithinPlansFolder, recentFilesFromEntries, savedOutputLinesFromEntries, successfulRecentFiles } from './turn-runtime/reinject.ts';
import { deriveCompactionParams, mergeSummaryInstructions, SUMMARY_FOCUS_INSTRUCTIONS, type CompactionModelShape } from './turn-runtime/compaction-policy.ts';
import { clearedResultFileName } from './turn-runtime/microcompact.ts';
import { CONTINUATION_LIMITS, zeroAutoCounters } from './turn-runtime/turn-state-machine.ts';
import { createTurnRuntime, type TurnRuntime, type TurnRuntimePlanDeps, type TurnRuntimePreDeliverDeps } from './turn-runtime/turn-runtime.ts';
import { createToolTruncationGate, type ToolTruncationGate } from './turn-runtime/tool-truncation.ts';
import { INCOMPLETE_TOOL_ARGS_RESULT } from './turn-runtime/reminders.ts';
import { resolveTurnRuntimeParams } from './turn-runtime/params.ts';
import { writeTurnRuntimeDiagEvent } from '../../shared/src/diagnostics/turn-runtime-diag.ts';
import { createTodoToolDefinition } from './turn-runtime/todo-tool.ts';
import { createPlanStore, type WorkerPlanStore } from './turn-runtime/plan-store.ts';
import { TURN_RUNTIME_FLAGS } from '../../shared/src/turn-runtime-flags.ts';
import type { PlanRecord } from '../../shared/src/protocol/plan.ts';
import { stripMessageSnapshot } from './event-forwarding.ts';

// Pi SDK
import {
  createAgentSession,
  SessionManager as PiSessionManager,
  AuthStorage as PiAuthStorage,
  ModelRegistry as PiModelRegistry,
  createReadToolDefinition,
  createBashToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
} from '@mariozechner/pi-coding-agent';
import type {
  AgentSession,
  AgentSessionEvent,
  AgentToolResult,
  AuthCredential,
  CreateAgentSessionOptions,
  ToolDefinition,
} from '@mariozechner/pi-coding-agent';

// Pi AI types
import type { TextContent as PiTextContent } from '@mariozechner/pi-ai';

// Pre-register the Bedrock provider module so the Pi SDK doesn't attempt a
// dynamic import of "./amazon-bedrock.js" — which fails in the bundled output
// because bun collapses everything into a single file.
// With the current Pi SDK (0.70.0 here), pi-ai is deduped (single hoisted
// copy), so one registration covers both pi-ai and pi-agent-core module scopes.
import { setBedrockProviderModule } from '@mariozechner/pi-ai';
import { bedrockProviderModule } from '@mariozechner/pi-ai/bedrock-provider';
setBedrockProviderModule(bedrockProviderModule);

// Model resolution (extracted for testability + custom-endpoint precedence)
import { resolvePiModel, isDeniedMiniModelId, isModelNotFoundError } from './model-resolution.ts';
import { pickProviderAppropriateMiniModel } from './pick-mini-model.ts';
import { ProxyToolRegistry } from './proxy-tool-registry.ts';
// POO-533 换脑底座：worker 侧脑子运行器（自建工具层、独立在途表，H5/H6/H7/H8）。
import { DelegateRunner } from './delegate-run.ts';
import { DELEGATE_PROJECT_CONTEXT_TOOLS, DELEGATE_CONNECTOR_TOOLS } from '../../shared/src/agent/delegate/toolset.ts';
import { BATCH_DELEGATE_NUDGE_TEXT, judgeBatchDelegateNudge } from '../../shared/src/agent/delegate/batch-nudge.ts';
import { resolveDelegateRuntimeParams } from '../../shared/src/agent/delegate/runtime-params.ts';
import { createTurnOutputState, delegateSettlementDelivered, noteReadishObservation, noteSuccessfulWrite, substantialOutputMet, type TurnOutputState } from '../../shared/src/agent/delegate/turn-output.ts';
import { unwrapUseToolInvocation } from '@polo-ai/session-tools-core';
import {
  buildCustomEndpointModelDef,
  normalizeCustomEndpointModelEntry,
  stripPiPrefix,
  type CustomEndpointModelEntry,
  type CustomEndpointModelOverrides,
} from './custom-endpoint-models.ts';

// Direct source imports from shared (bundled by bun build)
import { handleLargeResponse, estimateTokens, estimateTokensDensityAware, tokenLimitFor, LONG_RESPONSES_DIR } from '../../shared/src/utils/large-response.ts';
import { withTimeout, LLM_QUERY_TIMEOUT_MS } from '../../shared/src/agent/llm-tool.ts';
import type { LLMQueryRequest, LLMQueryResult } from '../../shared/src/agent/llm-tool.ts';
import { PI_TOOL_NAME_MAP, THINKING_TO_PI } from '../../shared/src/agent/backend/pi/constants.ts';
import type { ThinkingLevel as PiThinkingLevel } from '@mariozechner/pi-agent-core';
import { HELPER_THINKING_LEVEL } from '../../shared/src/agent/thinking-levels.ts';
import { getDefaultSummarizationModel } from '../../shared/src/config/models.ts';
import { createWebFetchTool } from './tools/web-fetch.ts';
import { resolveSearchProvider } from './tools/search/resolve-provider.ts';
import { createSearchTool } from './tools/search/create-search-tool.ts';
import type { SearchRecency } from './tools/search/types.ts';
import { allowPoloAiMetadataProperties, stripPoloAiMetadata } from './polo-ai-metadata-schema.ts';
import { applySystemPromptOverride } from './system-prompt-override.ts';
import { sanitizeShellToolInput } from '../../shared/src/agent/tool-env-sanitizer.ts';
import {
  buildSystemPermissionHint,
  defaultSystemPermissionHintContext,
  type SystemPermissionHintContext,
} from '../../shared/src/agent/core/system-permission-hint.ts';
// Side-effect-free registry module ONLY — never unified-network-interceptor.ts
// (module top level installs a global fetch proxy) nor interceptor-common.ts
// (module top level creates/rotates the interceptor log) in this subprocess.
import { clearActiveSessionTools } from '../../shared/src/pi-context-registry.ts';
import { applyPromptActiveSessionTools, applyToolResponseActiveSessionTools } from './active-session-tools.ts';
// POO-502: steer acknowledgement bookkeeping (see the module header for the
// two loss windows this closes). The controller is pure; this file only wires it.
import { createSteerAckController } from './steer-ack.ts';

// ============================================================
// Types — JSONL Protocol
// ============================================================

/** Credential union used in init and token_update messages */
type PiCredential =
  | { type: 'api_key'; key: string }
  | { type: 'oauth'; access: string; refresh: string; expires: number }
  | { type: 'iam'; accessKeyId: string; secretAccessKey: string; region?: string; sessionToken?: string };

/** Custom endpoint protocol — determines which streaming adapter Pi SDK uses */
type CustomEndpointApi = 'openai-completions' | 'anthropic-messages';

import type { ThinkingFamily } from '../../shared/src/agent/thinking-levels.ts';

/** Init message from main process — configures the Pi agent server */
interface InitMessage {
  type: 'init';
  apiKey: string;
  model: string;
  cwd: string;
  thinkingLevel: string;
  workspaceRootPath: string;
  sessionId: string;
  sessionPath: string;
  workingDirectory: string;
  plansFolderPath: string;
  miniModel?: string;
  agentDir?: string;
  providerType?: string;
  authType?: string;
  workspaceId?: string;
  baseUrl?: string;
  branchFromSdkSessionId?: string;
  branchFromSessionPath?: string;
  branchFromSdkTurnId?: string;
  customEndpoint?: { api: CustomEndpointApi; supportsImages?: boolean };
  customModels?: Array<string | { id: string; contextWindow?: number; supportsImages?: boolean; thinkingFamily?: ThinkingFamily }>;
  piAuth?: { provider: string; credential: PiCredential };
  credentialProxy?: { baseUrl: string; capability: string };
  /**
   * POO-488 review P0-1: explicit managed-search marker derived upstream from
   * the managed fact (managedBilling). A credential proxy alone does NOT mean
   * managed search — CLI self-supplied-key turns carry a passthrough proxy
   * and must keep provider-native search.
   */
  managedSearch?: boolean;
  credentialIsolation?: boolean;
  toolExecutionPolicy?: ToolExecutionPolicy;
  enableFileSandboxTools?: boolean;
  bundledSkillsDir?: string;
  compactionInstructions?: string;
  /**
   * POO-568: the operational compaction-automation switch (large-output
   * envelope + pressure-triggered microcompact), admin-synced in the main
   * process and forwarded here at init. Review P1-3: this init value only
   * SEEDS the runtime value — the same switch rides every prompt message,
   * and the per-request judgment (envelope branch + microcompact transform)
   * reads the refreshed value. Absent/false = the worker behaves exactly
   * like before (fail closed, 运营不配即关); the engineering master switch
   * TURN_RUNTIME_FLAGS.compactionAutomation gates it as well.
   */
  compactionAutomation?: boolean;
}

interface RuntimeConfigUpdateMessage {
  type: 'update_runtime_config';
  id: string;
  model: string;
  providerType?: string;
  authType?: string;
  baseUrl?: string;
  customEndpoint?: { api: CustomEndpointApi; supportsImages?: boolean };
  customModels?: Array<string | { id: string; contextWindow?: number; supportsImages?: boolean; thinkingFamily?: ThinkingFamily }>;
}

/** Messages from main process (stdin) */
type InboundMessage =
  | InitMessage
  | {
      type: 'prompt';
      id: string;
      canonicalTurnId: string;
      message: string;
      systemPrompt: string;
      images?: Array<{ type: 'image'; data: string; mimeType: string }>;
      activeSessionTools?: string[];
      /**
       * POO-568 review P1-3: the operational compaction-automation switch,
       * forwarded by the main process on EVERY prompt (admin-synced, read
       * live there — the same channel as activeSessionTools). Absent =
       * keep the current runtime value (the init value seeded it).
       */
      compactionAutomation?: boolean;
      /**
       * POO-481 (plan §4): this turn's plan hand-off from the main process.
       * Absent = no plan turn — the worker keeps recording/reporting the list
       * but never auto-continues from it (plan §11: sessions without the
       * field behave exactly like v0.91.0). `record` is the main process'
       * persisted copy (facts-stripped); the worker adopts it as the live
       * state. `continuation` = the plan continuation loop may run this turn.
       */
      plan?: { record: PlanRecord | null; continuation: boolean };
      /**
       * POO-569 B2: the approved-plan context pin (D6). The worker validates
       * the path (realpath inside plansFolderPath), reads the file and
       * reinjects it after a compaction. Absent = no plan section this turn.
       */
      contextPin?: { planPath?: string };
      /**
       * POO-570 C1 review P1-7: the user's ORIGINAL text for this turn,
       * before the main process appended hidden frames (system reminders,
       * plan reminders, …) to the effective message. The worker records it
       * as the key-requirements source — the persisted user entry carries
       * the framed form. Absent = no frames rode (byte-identical shape).
       */
      rawUserText?: string;
    }
  | { type: 'register_tools'; tools: ProxyToolDef[]; scope?: 'session' | 'pool' }
  | { type: 'tool_execute_response'; requestId: string; result: { content: string; isError: boolean }; activeSessionTools?: string[] }
  | { type: 'pre_tool_use_response'; requestId: string; action: 'allow' | 'block' | 'modify'; input?: Record<string, unknown>; reason?: string }
  | { type: 'abort'; canonicalTurnId?: string }
  | {
      type: 'mini_completion'; id: string; prompt: string
      /** R2 B5 (escalated tier): ride the connection DEFAULT model instead of the mini model. */
      model?: string
      /** R2 B5 (escalated tier): a REAL thinking level (polo ids) instead of the pinned off. */
      thinkingLevel?: 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    }
  | {
      type: 'llm_query';
      id: string;
      request: LLMQueryRequest;
      isolation?: 'no-tools';
      /**
       * POO-533: 信封新字段（LLMQueryRequest 形状不变）。thinkingLevel =
       * 这次调用的思考档位（缺省保持 HELPER_THINKING_LEVEL 旧行为）；
       * strictModel = 主进程已按档位解析好 request.model，worker 不做
       * 兼容回退，模型不兼容/解析不到时直接失败并如实报型号。
       */
      thinkingLevel?: string;
      strictModel?: boolean;
    }
  | { type: 'llm_query_cancel'; id: string }
  | { type: 'ensure_session_ready'; id: string }
  | { type: 'set_model'; model: string }
  | { type: 'set_thinking_level'; level: string }
  | { type: 'compact'; id: string; customInstructions?: string }
  | { type: 'set_auto_compaction'; id: string; enabled: boolean }
  | RuntimeConfigUpdateMessage
  | { type: 'steer'; id?: string; message: string }
  | { type: 'token_update'; piAuth: { provider: string; credential: PiCredential } }
  | {
      /** POO-481 (plan §4): the main process' answer to one `polo_plan_verify` request. */
      type: 'plan_verify_response';
      requestId: string;
      ok: boolean;
      /** ok=true: `{ overall, items: [{ id, passed, note? }], summary }` (plan §4). */
      verdict?: unknown;
      error?: string;
    }
  // POO-533 换脑底座：三条入站消息（可选新增；老主进程不发，行为不变）。
  | { type: 'delegate_run'; id: string; parentToolUseId: string; canonicalTurnId: string; request: import('../../shared/src/agent/delegate/contract.ts').DelegateRunRequest }
  | { type: 'delegate_cancel'; id: string }
  | { type: 'delegate_tool_response'; requestId: string; result: { content: string; isError: boolean } }
  | {
      /** POO-534: the main process' answer to one `polo_pre_deliver_verify` request. */
      type: 'pre_deliver_verify_response';
      requestId: string;
      ok: boolean;
      /** ok=true: `{ overall: 'passed'|'failed', issues?: [{kind, detail, sources?}] }` (plan §3.6). */
      verdict?: unknown;
      error?: string;
    }
  | { type: 'shutdown' };

/** Proxy tool definition from main process */
interface ProxyToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Canonical tool metadata propagated on Pi tool start events */
interface ToolExecutionMetadata {
  intent?: string;
  displayName?: string;
  source: 'interceptor';
}

type EnrichedToolExecutionStartEvent = Extract<AgentSessionEvent, { type: 'tool_execution_start' }> & {
  toolMetadata?: ToolExecutionMetadata;
};

type OutboundAgentEvent = AgentSessionEvent | EnrichedToolExecutionStartEvent;

/** Messages to main process (stdout) */
// POO-502: capabilities advertises optional protocol features; the ack
// counterpart of an id-bearing `steer` is `{ type: 'steer_ack', id, accepted }`.
interface OutboundReady { type: 'ready'; sessionId: string | null; capabilities: readonly string[] }
interface OutboundEvent { type: 'event'; canonicalTurnId: string; event: OutboundAgentEvent }
interface OutboundPreToolUseReq {
  type: 'pre_tool_use_request';
  canonicalTurnId: string;
  requestId: string;
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
}
interface OutboundToolExecReq {
  type: 'tool_execute_request';
  canonicalTurnId: string;
  requestId: string;
  toolCallId?: string;
  toolName: string;
  args: Record<string, unknown>;
}
interface OutboundMiniResult { type: 'mini_completion_result'; id: string; text: string | null }
interface OutboundLlmQueryResult {
  type: 'llm_query_result';
  id: string;
  result: LLMQueryResult | null;
  errorMessage?: string;
  /**
   * When set, signals the main process that a generic `error` with the same code
   * was also emitted on the error channel (for centralized auth-refresh detection).
   */
  errorCode?: string;
}
interface OutboundEnsureSessionReadyResult { type: 'ensure_session_ready_result'; id: string; sessionId: string | null }
interface OutboundCompactResult {
  type: 'compact_result';
  id: string;
  success: boolean;
  result?: { summary: string; firstKeptEntryId: string; tokensBefore: number };
  errorMessage?: string;
}
interface OutboundSetAutoCompactionResult {
  type: 'set_auto_compaction_result';
  id: string;
  success: boolean;
  enabled: boolean;
  errorMessage?: string;
}
interface OutboundRuntimeConfigUpdateResult {
  type: 'update_runtime_config_result';
  id: string;
  success: boolean;
  updated: boolean;
  errorMessage?: string;
}
interface OutboundSessionIdUpdate { type: 'session_id_update'; sessionId: string }
interface OutboundError { type: 'error'; canonicalTurnId?: string; message: string; code?: string }
// POO-533 换脑底座：两条出站消息（可选新增；老主进程忽略未知类型）。
interface OutboundDelegateToolReq {
  type: 'delegate_tool_request';
  delegateId: string;
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
}
interface OutboundDelegateResult {
  type: 'delegate_result';
  id: string;
  result: import('../../shared/src/agent/delegate/contract.ts').DelegateResultMessage['result'];
}
/** POO-502: acknowledgement for one id-bearing inbound `steer`. */
interface OutboundSteerAck { type: 'steer_ack'; id: string; accepted: boolean }

type OutboundMessage =
  | OutboundReady
  | OutboundEvent
  | OutboundPreToolUseReq
  | OutboundToolExecReq
  | OutboundMiniResult
  | OutboundLlmQueryResult
  | OutboundEnsureSessionReadyResult
  | OutboundCompactResult
  | OutboundSetAutoCompactionResult
  | OutboundRuntimeConfigUpdateResult
  | OutboundSessionIdUpdate
  | OutboundSteerAck
  | OutboundError
  | OutboundDelegateToolReq
  | OutboundDelegateResult;

// ============================================================
// State
// ============================================================

let piSession: AgentSession | null = null;
let piModelRegistry: PiModelRegistry | null = null;
let moduleAuthStorage: PiAuthStorage | null = null;
let unsubscribeEvents: (() => void) | null = null;

/**
 * POO-479 unit 3 — the worker turn runtime's session-scoped state:
 *  - `activeTurnRuntime` is the ONE owner of the running turn; the
 *    output-limit streamFn hooks and handleAbort reach it through here.
 *  - `mainSettingsManager` keeps the Polo-pinned settings of the MAIN session
 *    so the runtime can read the live `reserveTokens` (the compaction
 *    threshold's third input; retry-policy.ts keeps it real).
 *  - `compactionChain` serializes EVERY compaction on this worker (manual
 *    /compact, pre-send, overflow recovery) — the replacement for the deleted
 *    waitForCompaction polling (concurrent session.compact() calls were the
 *    documented AbortController race, polo-ai-oss#464).
 */
let activeTurnRuntime: TurnRuntime | null = null;
let mainSettingsManager: ReturnType<typeof createPoloRetrySettingsManager> | null = null;
const compactionChain = createCompactionChain();

/**
 * POO-569 B0 — the ACTIVE compaction model facts, read LIVE at call time.
 * The settings-manager pin (retry-policy.ts) receives this closure and
 * re-evaluates it on EVERY getCompactionSettings read, so a mid-session
 * model switch retunes the summary reserve from the very next request. The
 * module-level `piSession` (not a session-creation snapshot) is the source —
 * plan 最易做错 #3.
 */
function activeCompactionModel(): CompactionModelShape | undefined {
  return piSession?.agent.state.model as CompactionModelShape | undefined;
}

/**
 * POO-569 B0 — the compaction THRESHOLD reserve the turn runtime (and the
 * microcompact pressure trigger) consumes: under the policy flag it is the
 * per-model `min(outReserve, window) + 13000` (compaction-policy.ts), NOT
 * the SDK-facing summary reserve the settings manager now carries — the two
 * are different values on purpose (plan 最易做错 #2). Flag off / no usable
 * model window → the pre-policy fixed value from the settings manager.
 */
function activeThresholdReserveTokens(): number {
  if (TURN_RUNTIME_FLAGS.modelCompactionPolicy) {
    const params = deriveCompactionParams(activeCompactionModel());
    if (params) return params.thresholdReserveTokens;
  }
  return mainSettingsManager?.getCompactionSettings().reserveTokens ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
}

/**
 * POO-570 C2 — the session's BASE summary focus: the App SDK's own
 * compaction.instructions AS-IS (原样使用不追加); a desktop session gets the
 * default SUMMARY_FOCUS_INSTRUCTIONS. The `/compact <一句话>` one-shot merges
 * with this base through mergeSummaryInstructions (handleCompact) — neither
 * replaces the other (D14/CSU-03).
 */
function baseCompactionInstructions(): string | undefined {
  return initConfig?.compactionInstructions ?? SUMMARY_FOCUS_INSTRUCTIONS;
}

/**
 * POO-502: id-bearing steers are acknowledged (`steer_ack`) instead of being
 * silently handed to the base queue. `beginTurn`/`closeTurn` bracket the turn
 * in handleAdmittedPrompt; the finalize-time close fires from the runtime's
 * emit closures BEFORE the terminal events (and from the legacy error catch),
 * so the main process still consumes the acks within the ending turn.
 */
const steerAck = createSteerAckController({
  getSession: () => piSession,
  reply: (id, accepted) => send({ type: 'steer_ack', id, accepted }),
  debug: debugLog,
});

/**
 * POO-435 (review R2): the most recent Polo-resolved thinking level, as the
 * worker's single source of truth. pi's `AgentSession.setModel` re-derives the
 * level from the PREVIOUS model (agent-session.js `_getThinkingLevelForModelSwitch`):
 * when the old model's family does not support thinking it falls back to pi's
 * settings default, so a switch from a non-thinking family onto deepseek lands
 * on `medium` on the wire while Polo still believes max. Set at session
 * creation (`init`) and by every `set_thinking_level`; replayed after both
 * `setModel` call sites. Pi clamps the replayed value with the same
 * per-family model-definition logic used at creation (`thinkingLevelMap`,
 * `reasoning`), so unknown families simply keep no-op clamping.
 */
let lastPoloThinkingLevel: PiThinkingLevel | undefined;

/**
 * POO-435 (review R3): compaction-summary thinking pin state. While a
 * compaction is running, the session's pi thinking level is temporarily
 * pinned to off (HELPER_THINKING_LEVEL); `compactionPinnedLevel` holds the
 * saved level so `compaction_end` can restore it. `unsubscribeCompactionPin`
 * detaches the event watcher when a session is rebuilt.
 */
let compactionPinnedLevel: PiThinkingLevel | null = null;
let unsubscribeCompactionPin: (() => void) | null = null;

// Init config (set on 'init' message)
let initConfig: Extract<InboundMessage, { type: 'init' }> | null = null;

/**
 * POO-568 review P1-3: the operational compaction-automation switch as a
 * RUNTIME value. The main process reads the admin-synced switch live and
 * forwards it on EVERY prompt message (the same channel as
 * activeSessionTools); the init value only seeds this variable. The
 * install-time-only read left a window where the main process had flipped
 * the switch but the worker still ran the session-creation value — the
 * per-request judgment (envelope branch + microcompact transform) now uses
 * this variable's latest value.
 */
let runtimeCompactionAutomation = false;

// Mutable state
let currentUserMessage = '';

/**
 * POO-569 B2: THIS turn's approved-plan context pin (D6). Set at prompt
 * admission (handleAdmittedPrompt), read by the reinjection collector — the
 * pin rides every prompt message while the approvedPlan marker is set, so a
 * mid-execution AUTO compaction still sees the plan. Absent/invalid path →
 * no plan section (fail closed).
 */
let currentTurnContextPin: { planPath?: string } | undefined;

/**
 * POO-570 C1 review P1-7: the RAW user text of recent prompts, keyed by the
 * EXACT framed message the worker received (the jsonl user entry persists
 * the framed form; this map recovers the user's original words for the
 * key-requirements gatherer). Bounded memory; a worker restart loses it and
 * the gatherer falls back to stripping the known suffix frames.
 */
const rawUserTextByFramedMessage = new Map<string, string>();
const RAW_USER_TEXT_MEMORY = 100;

function rememberRawUserText(framedMessage: string, rawUserText: string): void {
  if (rawUserText === framedMessage) return;
  rawUserTextByFramedMessage.set(framedMessage, rawUserText);
  if (rawUserTextByFramedMessage.size > RAW_USER_TEXT_MEMORY) {
    const oldest = rawUserTextByFramedMessage.keys().next().value;
    if (oldest !== undefined) rawUserTextByFramedMessage.delete(oldest);
  }
}

/**
 * POO-570 C1 review round-3 R1: the normalized RAW texts of the user
 * messages STILL in the live model context — the builder skips them at
 * RENDER time (they ride the retained tail; re-injecting would only burn
 * budget) while the gatherer keeps collecting them, so a later compaction
 * that cuts an alive message still finds it in the injected entry's details.
 * Computed with the SAME rawTextOf/strip pipeline as the gatherer
 * (liveKeyRequirementTexts). Best-effort: a failing read yields an empty set
 * (nothing skipped).
 */
function aliveRequirementTextsOf(session: { agent: { state: { messages: readonly unknown[] } } }): Set<string> {
  try {
    return liveKeyRequirementTexts(session.agent.state.messages, framed => rawUserTextByFramedMessage.get(framed));
  } catch {
    // best-effort — the gatherer must never break the turn
    return new Set();
  }
}

/**
 * POO-569 B2: the approved-plan containment check + read lives in
 * reinject.ts (readPlanWithinPlansFolder) so it stays unit-testable; this
 * wrapper wires the skip notes to the `reinject_plan_skipped` diag event.
 */
function readApprovedPlanForReinject(planPath: string | undefined, plansFolderPath: string | undefined): string | undefined {
  return readPlanWithinPlansFolder(planPath, plansFolderPath, reason => {
    writeTurnRuntimeDiagEvent({ event: 'reinject_plan_skipped', reason });
  });
}

// Pending promises for async handshakes
const pendingPreToolUse = new Map<string, { resolve: (response: { action: string; input?: Record<string, unknown>; reason?: string }) => void }>();
const promptTurns = new PromptTurnContexts();
const pendingToolExecutions = new Map<string, { resolve: (result: { content: string; isError: boolean }) => void }>();

// ============================================================
// POO-481 — the worker plan (task list) store (unit U2)
// ============================================================

/**
 * ONE live list per worker session, written by the model's `todo` tool and
 * reported as `polo_plan_update` events (plan §4). `TURN_RUNTIME_FLAGS.
 * planTool=false` removes the tool; the store then simply never fills.
 */
let planStore: WorkerPlanStore | null = null;

/**
 * POO-481 (plan §4): the main process' answers to `polo_plan_verify`
 * requests. U2 registers nothing (the verify emission is unit U3) — the
 * resolver map is the only place a late/stray response can land cleanly.
 */
const pendingPlanVerifies = new Map<string, (response: { ok: boolean; verdict?: unknown; error?: string }) => void>();

function ensurePlanStore(): WorkerPlanStore {
  if (planStore === null) {
    planStore = createPlanStore({
      now: () => Date.now(),
      currentUserMessage: () => currentUserMessage,
      emitUpdate: ({ record, supersededId }) => emitPlanUpdate(record, supersededId),
      debug: debugLog,
    });
  }
  return planStore;
}

/** One `polo_plan_update` on the `event` envelope, correlated to the active turn (plan §4). */
function emitPlanUpdate(record: PlanRecord, supersededId?: string, turnId?: string): void {
  const effectiveTurnId = turnId ?? activeTurnRuntime?.turnId;
  if (typeof effectiveTurnId !== 'string' || effectiveTurnId.length === 0) {
    debugLog('plan update without an active turn — dropped');
    return;
  }
  send({
    type: 'event',
    canonicalTurnId: effectiveTurnId,
    event: {
      type: 'polo_plan_update',
      ...(supersededId !== undefined ? { supersededId } : {}),
      snapshot: record,
    } as unknown as OutboundAgentEvent,
  });
}

/** The `todo` tool's bridge into the store (plan §1 acceptance / rejection semantics). */
function applyTodoThroughStore(entries: readonly unknown[]): { ok: boolean; text: string } {
  const turnId = activeTurnRuntime?.turnId;
  if (typeof turnId !== 'string' || turnId.length === 0) {
    // The tool only executes inside a turn; this is a defensive guard.
    return { ok: false, text: 'Rejected — the task list is unavailable outside an active turn.' };
  }
  return ensurePlanStore().applySnapshot(entries, turnId);
}

/**
 * POO-481 unit U3 (plan §4/§5) — the turn runtime's plan surface, wired to
 * the worker plan store and the `polo_plan_verify` wire. The verify dep
 * registers the resolver BEFORE emitting the request (the main process'
 * `plan_verify_response` can only arrive after the request is on the wire,
 * but registration-first makes the ordering airtight). U5 swaps the
 * placeholder answering side in the main process; the wire shape stays.
 */
function planRuntimeDeps(turnId: string): TurnRuntimePlanDeps {
  const store = ensurePlanStore();
  return {
    continuationActive: () =>
      store.continuationActive()
      && TURN_RUNTIME_FLAGS.autoContinue
      && TURN_RUNTIME_FLAGS.planTool
      && TURN_RUNTIME_FLAGS.planContinuation,
    getRecord: () => store.getRecord(),
    setStatus: (status, extra, tid) => store.setStatus(status, extra, tid),
    countNoProgressRound: (progressed, tid) => store.countNoProgressRound(progressed, tid),
    reopenVerificationFailures: (failedIds, tid) => store.reopenVerificationFailures(failedIds, tid),
    recordTrace: (row, tid) => store.recordTrace(row, tid),
    planVerify: (requestId, replyExcerpt) => new Promise<{ ok: boolean; verdict?: unknown; error?: string }>(resolve => {
      pendingPlanVerifies.set(requestId, resolve);
      send({
        type: 'event',
        canonicalTurnId: turnId,
        // replyExcerpt (U5 review 必修2): the held merged reply's first
        // 2 000 chars — optional, so an older runtime that never passes it
        // produces the exact pre-U5-review wire shape.
        event: { type: 'polo_plan_verify', requestId, ...(replyExcerpt ? { replyExcerpt } : {}) } as unknown as OutboundAgentEvent,
      });
    }),
    // POO-481 review (建议5): the runtime gave up on the wait (300s deadline
    // / abort give-up) — drop the resolver so the entry cannot leak until
    // process exit; a late plan_verify_response hits the "no pending request"
    // drop below.
    planVerifyAbandoned: requestId => {
      const resolver = pendingPlanVerifies.get(requestId);
      if (resolver) {
        pendingPlanVerifies.delete(requestId);
        resolver({ ok: false, error: 'plan verification wait abandoned' });
      }
    },
    emitFinalSnapshot: tid => {
      const record = store.getRecord();
      if (record) emitPlanUpdate(record, undefined, tid);
    },
  };
}

/**
 * POO-534 (plan §3.6) — the main process' answers to `polo_pre_deliver_verify`
 * requests. Same resolver-table discipline as `pendingPlanVerifies`:
 * registration BEFORE the request goes on the wire, `preDeliverVerifyAbandoned`
 * drops the entry, and a late `pre_deliver_verify_response` without a pending
 * request is dropped.
 */
const pendingPreDeliverVerifies = new Map<string, (response: { ok: boolean; verdict?: unknown; error?: string }) => void>();

// ============================================================
// POO-534 — the per-turn output tracking (够分量门槛) and the 出场① nudge
// observation. ONE module-level tracker, reset at every turn admission; the
// tool wrapper (wrapSingleTool — EVERY tool, builtin and proxy alike, runs
// through it) feeds it.
// ============================================================

/** POO-534: the per-turn tracker state comes from the SHARED pure accounting (turn-output.ts — the same口径 the tests drive). */
let turnTracking: TurnOutputState = createTurnOutputState();

/** Turn admission / teardown resets the tracker — stale turns never leak in. */
function resetTurnOutputTracking(): void {
  turnTracking = createTurnOutputState();
}

/**
 * POO-534 阻塞 1 修正: Pi session tools register as `mcp__session__<name>`
 * (session-tool-defs.ts adds the prefix the Pi SDK expects), so BARE-name
 * comparisons (`=== 'delegate'`) never matched — the whole 出场① /
 * threshold tracking was dead code on the Pi channel. Strip the prefix
 * first; a `use_tool` dispatch is unwrapped to the INNER tool (its args are
 * `{ name, arguments }`).
 */
function bareObservedToolName(toolName: string): string {
  return toolName.replace(/^(mcp__session__|session__)/, '');
}

/**
 * Record one tool observation into the per-turn tracker (called for EVERY
 * executed tool result, error or not). The write/read byte·path accounting
 * lives in the SHARED pure module (turn-output.ts):
 *  - written bytes = THIS turn's actually-written content (Write.content /
 *    Edit new_string), NOT the on-disk size — a one-line edit of a ≥4KB
 *    file stays below the threshold (NP-16); files produced by Bash etc.
 *    carry no content bytes and are NOT counted (known limitation, left to
 *    acceptance observation);
 *  - read paths = SUCCESSFUL `Read` calls only (directory tools' arguments
 *    do not count — 阻塞 1/建议 13 口径), strings normalized;
 *  - `delegate` marks on DELIVERED settlements only (F1: the settlement rides
 *    in-band on the same result with isError=false — no_output / cancelled /
 *    timed_out / errored calls must keep the 出场① nudge armed);
 *  - `generate_app` on success only.
 */
function noteTurnToolObservation(sdkToolName: string, inputObj: Record<string, unknown>, isError: boolean, resultText?: string): void {
  const bareName = bareObservedToolName(sdkToolName);
  if (bareName === 'use_tool') {
    // A use_tool dispatch: observe the INNER tool with its unwrapped args.
    const unwrapped = unwrapUseToolInvocation(inputObj, bare => true);
    if (unwrapped.ok) {
      noteTurnToolObservation(bareObservedToolName(unwrapped.bareName), unwrapped.args, isError, resultText);
    }
    return;
  }
  if (bareName === 'delegate') {
    // F1（真机 coral-thunder）: only a delegate that DELIVERED counts as
    // called. The failed gatekeeper set this flag unconditionally and
    // silenced the batch hint for the WHOLE turn — the main agent self-read
    // all 12 contracts. An errored call or a no_output/cancelled/timed_out
    // settlement leaves the nudge armed.
    turnTracking.delegateCalled = isError ? false : delegateSettlementDelivered(resultText);
    return;
  }
  if (bareName === 'generate_app') {
    if (!isError) turnTracking.generateAppCalled = true;
    return;
  }
  if (isError) return;
  noteSuccessfulWrite(turnTracking, bareName, inputObj);
  noteReadishObservation(turnTracking, bareName, inputObj);
}

/** Whether the delegate tool is REALLY registered this session (the Pi session set carries the `mcp__session__` prefix). */
function delegateRegisteredForSession(): boolean {
  return proxyToolRegistry.sessionToolNames.includes(`mcp__session__delegate`);
}

/**
 * The 出场① nudge (plan §3.6): evaluated on a SUCCESSFUL read result —
 * the moment the model has demonstrated batch reading. All judgment inputs
 * come from THIS turn's tracker; fires at most once per turn (alreadyNudged),
 * never after a DELIVERED `delegate` settlement (F1: a failed one —
 * no_output/cancelled/timed_out/errored — keeps the nudge armed), never
 * without the tool REALLY registered (阻塞 1: the registered name carries
 * the session prefix).
 */
function maybeBatchDelegateNudge(sdkToolName: string): string | undefined {
  if (bareObservedToolName(sdkToolName) !== 'Read') return undefined;
  const shouldNudge = judgeBatchDelegateNudge({
    distinctReadPaths: turnTracking.readPaths.size,
    delegateCalled: turnTracking.delegateCalled,
    delegateAvailable: delegateRegisteredForSession(),
    batchThreshold: resolveDelegateRuntimeParams().batchThreshold,
    alreadyNudged: turnTracking.batchNudged,
  });
  if (!shouldNudge) return undefined;
  turnTracking.batchNudged = true;
  debugLog(`batch-delegate-nudge: ${turnTracking.readPaths.size} distinct read paths this turn — appending the 出场① hint`);
  return BATCH_DELEGATE_NUDGE_TEXT;
}

/**
 * POO-534 — the turn runtime's pre-delivery surface, wired to the tracker and
 * the `pre_deliver_verify` wire (the exact surface session-server passes to
 * createTurnRuntime). The substantial-output threshold reads the SHARED
 * DELEGATE_RUNTIME parameter table (`substantialOutputMinBytes`; the sum of
 * this turn's written/modified files, or `generate_app` was called).
 */
function preDeliverRuntimeDeps(turnId: string): TurnRuntimePreDeliverDeps {
  return {
    preDeliverActive: () => {
      if (!TURN_RUNTIME_FLAGS.preDeliverCheck) return false;
      // 阻塞 2 修正口径: THIS turn's actually-written content bytes (see
      // turn-output.ts), not the on-disk file size.
      return substantialOutputMet(turnTracking, resolveDelegateRuntimeParams().substantialOutputMinBytes);
    },
    writtenPaths: () => [...turnTracking.writtenPaths],
    preDeliverVerify: (requestId, payload) => new Promise<{ ok: boolean; verdict?: unknown; error?: string }>(resolve => {
      pendingPreDeliverVerifies.set(requestId, resolve);
      send({
        type: 'event',
        canonicalTurnId: turnId,
        event: {
          type: 'polo_pre_deliver_verify',
          requestId,
          writtenPaths: payload.writtenPaths,
          ...(payload.replyExcerpt ? { replyExcerpt: payload.replyExcerpt } : {}),
          waitMs: payload.waitMs,
        } as unknown as OutboundAgentEvent,
      });
    }),
    preDeliverVerifyAbandoned: requestId => {
      const resolver = pendingPreDeliverVerifies.get(requestId);
      if (resolver) {
        pendingPreDeliverVerifies.delete(requestId);
        resolver({ ok: false, error: 'pre-deliver verification wait abandoned' });
      }
    },
  };
}

// Proxy tool definitions from main process — BOTH scopes are REPLACED
// wholesale per registration (session: per-turn capability bits like
// request_user_input must fail closed; pool: the sender always sends the
// complete source-tool set, so omission is removal and an empty set clears
// it — POO-639 D1). See proxy-tool-registry.ts for the scope semantics.
const proxyToolRegistry = new ProxyToolRegistry();

// Speculative prefetch for read-only tools (enables parallel execution despite Pi SDK's sequential loop).
// When the LLM emits multiple call_llm tool calls in a single message, we fire all requests
// to the main process in parallel on message_end (before executeToolCalls iterates sequentially).
// Each proxy tool's execute() then hits the cache instead of sending a new request.
const PREFETCHABLE_TOOLS = new Set(['call_llm']);
const prefetchCache = new Map<string, Promise<{ content: string; isError: boolean }>>();

/**
 * POO-480 unit 7 — the truncated-tool-call gate, shared by the ACTIVE turn
 * runtime (records the ids at the length-stopped message_end, resets it per
 * turn) and the execution chain below (wrapSingleTool / proxy tools /
 * prefetch skip). Module-level because the tool wrappers close over it at
 * session creation while the runtime is per-turn.
 */
const toolTruncationGate: ToolTruncationGate = createToolTruncationGate({
  blockLimit: CONTINUATION_LIMITS.toolTruncationBlocks,
  onBudgetExceeded: () => activeTurnRuntime?.haltForToolTruncationBudget(),
  debug: turnRuntimeDebugLog,
});

/** The main session's output-limit policy (unit 7: the raise ladder's surface). */
let mainSessionOutputLimitPolicy: OutputLimitPolicy | null = null;

function isPrefetchableTool(toolName: string): boolean {
  const stripped = toolName.replace(/^(mcp__session__|session__)/, '');
  return PREFETCHABLE_TOOLS.has(stripped);
}

// Proxy tools changed since last session creation — session needs recreation.
// Single source of truth: ProxyToolRegistry.toolsChanged.

// ============================================================
// JSONL I/O
// ============================================================

function send(msg: OutboundMessage): void {
  const line = JSON.stringify(msg);
  process.stdout.write(line + '\n');
}

function debugLog(message: string): void {
  // Write debug messages to stderr so they don't interfere with JSONL protocol
  process.stderr.write(`[pi-server] ${message}\n`);
}

/**
 * POO-479 review: the per-request output-limit logs (issued / end / limit
 * change) are debug-only and gated behind POLO_TURN_RUNTIME_DEBUG=1, so the
 * default run keeps stderr quiet. Hook FAILURES are NOT gated here — the
 * output-limit module records them as `turn_runtime_hook_failed` diagnostic
 * events (see turn-runtime/output-limit.ts).
 */
function turnRuntimeDebugLog(message: string): void {
  if (process.env.POLO_TURN_RUNTIME_DEBUG !== '1') return;
  debugLog(message);
}

/**
 * POO-479 unit 1: every model request on BOTH session kinds (main + ephemeral)
 * explicitly sends the registered output limit instead of the SDK's
 * min(registered, 32000) hard cap, with the transparent downgrade ladder
 * behind it. The hooks log what unit 1 needs to verify on a debug session —
 * request issuance (the watchdog base time), attempt ends and limit changes.
 * POO-479 unit 3: the MAIN session additionally passes the `extraHooks` bridge
 * (see turnRuntimeBridgeHooks) so the active turn runtime's watchdogs see
 * request issued / provider events / request ends and the downgrade counter;
 * ephemeral (mini-completion) sessions keep logging-only hooks — helper
 * traffic during a turn must not arm the turn's watchdogs.
 */
function installPoloOutputLimit(session: AgentSession, extraHooks: OutputLimitHooks = {}): OutputLimitPolicy {
  const policy = createOutputLimitPolicy();
  installOutputLimitStream(session, policy, {
    onRequestIssued: info => {
      turnRuntimeDebugLog(`[output-limit] request issued: model=${info.model} maxTokens=${info.maxTokens ?? 'sdk_default'}`);
      extraHooks.onRequestIssued?.(info);
    },
    onProviderEvent: event => {
      extraHooks.onProviderEvent?.(event);
    },
    onRequestEnd: info => {
      turnRuntimeDebugLog(`[output-limit] request end: model=${info.model} maxTokens=${info.maxTokens ?? 'sdk_default'} outcome=${info.outcome}`);
      extraHooks.onRequestEnd?.(info);
    },
    onLimitChange: info => {
      turnRuntimeDebugLog(`[output-limit] ${info.kind}: model=${info.model} ${info.from} -> ${info.to}`);
      extraHooks.onLimitChange?.(info);
    },
  });
  return policy;
}

/**
 * POO-568 A3: persists one microcompact-cleared result's FULL text to the
 * session's long_responses/ envelope directory under its DETERMINISTIC name
 * (cleared_<sanitized toolCallId>.txt) — the placeholder is byte-stable
 * across requests, so the prompt cache keeps hitting. Returns the absolute
 * path, or null when the write failed (the caller keeps that result
 * uncleared: a placeholder must never point at a missing file).
 */
function createClearedResultWriter(sessionPath: string): (candidate: { toolCallId: string; toolName: string; text: string }) => string | null {
  // P1-4: an empty sessionPath would join('' , 'long_responses') into a
  // RELATIVE path — the file would land in the worker's cwd (the project
  // directory) and the placeholder/event would carry a relative path.
  // Fail closed: no write, the caller keeps the result uncleared.
  if (!sessionPath) return () => null;
  const clearedDir = join(sessionPath, LONG_RESPONSES_DIR);
  let directoryReady = false;
  return candidate => {
    try {
      if (!directoryReady) {
        mkdirSync(clearedDir, { recursive: true, mode: 0o700 });
        directoryReady = true;
      }
      const absolutePath = join(clearedDir, clearedResultFileName(candidate.toolCallId));
      // P1-2: the deterministic name makes the content request-invariant —
      // when the file already exists with the SAME size, the write is a
      // no-op re-persist of identical bytes: skip it (pressure requests
      // re-plan the same candidates while the session state stays fat).
      try {
        const existing = statSync(absolutePath);
        if (existing.isFile() && existing.size === Buffer.byteLength(candidate.text, 'utf8')) {
          return absolutePath;
        }
      } catch {
        // ENOENT → the file does not exist yet: fall through to the write.
      }
      writeFileSync(absolutePath, candidate.text, { mode: 0o600 });
      return absolutePath;
    } catch (error) {
      debugLog(`Microcompact cleared-result write failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  };
}

/**
 * POO-479 unit 3: hooks that forward to the ACTIVE turn runtime. Installed on
 * the main session only; a no-op whenever no turn is running (e.g. requests
 * from a manual mini completion outside a turn).
 */
function turnRuntimeBridgeHooks(): OutputLimitHooks {
  return {
    onRequestIssued: () => activeTurnRuntime?.onRequestIssued(),
    onProviderEvent: () => activeTurnRuntime?.onProviderEvent(),
    onRequestEnd: () => activeTurnRuntime?.onRequestEnd(),
    // POO-480 review P3-1: the kind distinguishes a true downgrade from a
    // rejected raise's fallback — only the former counts as a downgrade.
    onLimitChange: info => activeTurnRuntime?.onLimitChange(info.kind),
  };
}

/** Find the most recent .jsonl session file in a directory. */
function findMostRecentSessionFile(sessionDir: string): string | null {
  if (!existsSync(sessionDir)) return null;
  let best: { path: string; mtime: number } | null = null;
  for (const entry of readdirSync(sessionDir)) {
    if (!entry.endsWith('.jsonl')) continue;
    const fullPath = join(sessionDir, entry);
    const mtime = statSync(fullPath).mtimeMs;
    if (!best || mtime > best.mtime) {
      best = { path: fullPath, mtime };
    }
  }
  return best?.path ?? null;
}

// ============================================================
// Pi Session Management
// ============================================================

function resolvedCwd(): string {
  const wd = initConfig?.cwd || initConfig?.workingDirectory || process.cwd();
  if (wd.startsWith('~/')) return join(homedir(), wd.slice(2));
  if (wd === '~') return homedir();
  return wd;
}

// Helper: derive preferCustomEndpoint flag from init config
function shouldPreferCustomEndpoint(): boolean {
  return Boolean(initConfig?.customEndpoint && initConfig?.baseUrl?.trim());
}

function resolveRuntimePiModel(
  registry: PiModelRegistry,
  modelId: string,
  preferredProvider?: string,
  preferCustomEndpoint?: boolean,
): ReturnType<typeof resolvePiModel> {
  const model = resolvePiModel(registry, modelId, preferredProvider, preferCustomEndpoint);
  if (!model || !initConfig?.credentialProxy?.baseUrl) return model;
  return {
    ...model,
    baseUrl: initConfig.credentialProxy.baseUrl,
  };
}

/**
 * Expose the active Pi model API/provider/base URL to the interceptor process.
 * This gives the interceptor a robust routing hint (instead of brittle URL-only matching).
 */
function setInterceptorApiHints(model: { api?: string; provider?: string; baseUrl?: string } | undefined): void {
  if (!model) {
    delete process.env.POLO_AI_PI_MODEL_API;
    delete process.env.POLO_AI_PI_MODEL_PROVIDER;
    delete process.env.POLO_AI_PI_MODEL_BASE_URL;
    return;
  }

  process.env.POLO_AI_PI_MODEL_API = model.api || '';
  process.env.POLO_AI_PI_MODEL_PROVIDER = model.provider || '';
  process.env.POLO_AI_PI_MODEL_BASE_URL = model.baseUrl || '';

  debugLog(
    `[interceptor-hint] api=${process.env.POLO_AI_PI_MODEL_API || '-'} provider=${process.env.POLO_AI_PI_MODEL_PROVIDER || '-'} baseUrl=${process.env.POLO_AI_PI_MODEL_BASE_URL || '-'}`,
  );
}

/**
 * Resolve the API key for custom endpoint auth.
 * Returns empty string for local endpoints (Ollama etc.) that don't need auth.
 */
function resolveCustomEndpointApiKey(): string {
  if (initConfig?.piAuth?.credential?.type === 'api_key') {
    return initConfig.piAuth.credential.key;
  }
  const key = initConfig?.apiKey || '';
  if (!key && initConfig?.baseUrl) {
    if (isLocalhostUrl(initConfig.baseUrl)) {
      // Local endpoints (Ollama, LM Studio) don't need auth.
      // Pi SDK requires a truthy apiKey to register models, so use a placeholder.
      return 'not-needed';
    }
    debugLog('[custom-endpoint] Warning: no API key found for non-localhost endpoint — requests will likely fail');
  }
  return key;
}

function isLocalhostUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    const normalizedHostname = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
    return normalizedHostname === 'localhost' || normalizedHostname === '127.0.0.1' || normalizedHostname === '::1';
  } catch {
    return false;
  }
}

/** Model IDs currently registered under the custom-endpoint provider */
let customEndpointModelIds: Set<string> = new Set();

/**
 * Register (or re-register) the custom-endpoint provider with the given models.
 * Note: registerProvider replaces the entire provider, so we maintain a Set of all
 * known model IDs and always pass the full set.
 */
const customModelOverrides = new Map<string, CustomEndpointModelOverrides>();

function registerCustomEndpointModels(
  registry: PiModelRegistry,
  api: CustomEndpointApi,
  baseUrl: string,
  models: CustomEndpointModelEntry[],
): void {
  for (const m of models) {
    customEndpointModelIds.add(m.id);
    if (m.contextWindow || m.supportsImages !== undefined || m.thinkingFamily !== undefined) {
      customModelOverrides.set(m.id, {
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.supportsImages !== undefined ? { supportsImages: m.supportsImages } : {}),
        ...(m.thinkingFamily !== undefined ? { thinkingFamily: m.thinkingFamily } : {}),
      });
    }
  }
  const allIds = [...customEndpointModelIds];
  registry.registerProvider('custom-endpoint', {
    baseUrl,
    apiKey: resolveCustomEndpointApiKey(),
    api,
    authHeader: true,
    models: allIds.map(id => buildCustomEndpointModelDef(
      id,
      { supportsImages: initConfig?.customEndpoint?.supportsImages === true },
      customModelOverrides.get(id),
    )),
  });
  debugLog(`Registered custom endpoint: ${baseUrl} with ${allIds.length} model(s) [${allIds.join(', ')}], api: ${api}`);
}

/**
 * Create an in-memory auth storage pre-loaded with the user's credentials
 * and a model registry backed by it. Used by both the main session and
 * ephemeral queryLlm sessions.
 */
function createAuthenticatedRegistry(): {
  authStorage: PiAuthStorage;
  modelRegistry: PiModelRegistry;
} {
  // Reuse module-level authStorage if already created (allows token_update to mutate it).
  // Only create a new one on first call or after re-init.
  if (!moduleAuthStorage) {
    moduleAuthStorage = PiAuthStorage.inMemory();
  }
  const authStorage = moduleAuthStorage;
  if (initConfig?.piAuth) {
    const { provider, credential } = initConfig.piAuth;
    // Pi SDK 0.70.0's AuthCredential union (ApiKeyCredential | OAuthCredential) doesn't
    // include 'iam' as a first-class member, but the auth storage accepts it at runtime
    // — the Bedrock provider module reads AWS env directly; this `set` keeps Pi SDK's
    // internal provider-tracking consistent regardless of credential shape.
    authStorage.set(provider, credential as unknown as AuthCredential);
    debugLog(`Injected ${credential.type} credential for provider: ${provider}`);
  } else if (initConfig?.apiKey) {
    authStorage.set('anthropic', { type: 'api_key', key: initConfig.apiKey });
    debugLog('Injected API key into auth storage (legacy fallback)');
  }

  const modelRegistry = PiModelRegistry.inMemory(authStorage);

  // Register custom endpoint models dynamically via Pi SDK's registerProvider API.
  // This makes arbitrary OpenAI/Anthropic-compatible endpoints work through the Pi SDK
  // by creating synthetic Model<Api> objects that the SDK requires.
  const hasCustomEndpoint = !!initConfig?.baseUrl?.trim();
  if (hasCustomEndpoint && initConfig?.customEndpoint) {
    const { api } = initConfig.customEndpoint;
    const modelEntries: CustomEndpointModelEntry[] = (initConfig.customModels?.length
      ? initConfig.customModels
      : [initConfig.model || 'default']
    ).map(normalizeCustomEndpointModelEntry);
    customEndpointModelIds = new Set();  // Reset on fresh registry creation
    registerCustomEndpointModels(
      modelRegistry,
      api,
      initConfig.credentialProxy?.baseUrl ?? initConfig.baseUrl!.trim(),
      modelEntries,
    );
  } else if (hasCustomEndpoint && !initConfig?.customEndpoint) {
    debugLog('Custom endpoint without protocol config — models may not resolve. Set customEndpoint.api for proper routing.');
  }

  return { authStorage, modelRegistry };
}

async function ensureSession(): Promise<AgentSession> {
  if (piSession) return piSession;
  if (!initConfig) throw new Error('Cannot create session: init not received');

  const cwd = resolvedCwd();

  const { authStorage, modelRegistry } = createAuthenticatedRegistry();
  // Store at module scope for set_model handler
  piModelRegistry = modelRegistry;

  // Build tools: coding tools + web tools wrapped with permission hooks + proxy tools.
  // Search provider is selected based on the user's LLM connection:
  //   - Managed turns (managedSearch flag) → gateway managed search channels
  //   - OpenAI/OpenRouter → Responses API built-in web_search
  //   - ChatGPT Plus (openai-codex) → ChatGPT backend responses endpoint
  //   - Google → Gemini API with googleSearch grounding
  //   - Others → DuckDuckGo fallback
  //
  // IMPORTANT: resolve dynamically on each search call so token_update refreshes
  // are used without recreating the session.
  const searchProvider = {
    get name() {
      return resolveSearchProvider(initConfig?.piAuth, initConfig?.credentialProxy, initConfig?.managedSearch).name;
    },
    // POO-488 review P2-6: degradation notes ride the search outcome itself,
    // so this wrapper is a pure pass-through — no mutable shared note slot.
    async search(query: string, count: number, recency?: SearchRecency) {
      return resolveSearchProvider(initConfig?.piAuth, initConfig?.credentialProxy, initConfig?.managedSearch)
        .search(query, count, recency);
    },
  };
  const managed = initConfig.toolExecutionPolicy === 'managed-file-only';
  const appSandbox = initConfig.toolExecutionPolicy === 'app-sandbox';
  const restricted = managed || appSandbox;
  const webTools = restricted ? [] : [createSearchTool(searchProvider), createWebFetchTool(() => initConfig?.sessionPath || null)];

  // Pi SDK 0.70.0 registration contract:
  //   - `customTools` accepts ToolDefinition[] — our hook-wrapped objects go here
  //   - `tools` is a string[] name allowlist — MUST include every tool we want active,
  //     otherwise Pi SDK defaults to the built-in [read, bash, edit, write] set and
  //     silently filters out everything else. Custom tool names with matching built-in
  //     names override the SDK's raw implementation inside _refreshToolRegistry, so
  //     our hooked versions take effect (permissions + large-response summarization).
  //   - Do NOT pass tool *objects* to `tools` — `allowedToolNames = new Set(options.tools)`
  //     then `.has(name)` returns false for every string lookup → zero tools active.
  let builtinDefs: ToolDefinition<any, any>[] = managed ? [
    createReadToolDefinition(cwd),
    createEditToolDefinition(cwd),
    createWriteToolDefinition(cwd),
    createLsToolDefinition(cwd),
  ] : appSandbox ? (initConfig.enableFileSandboxTools === false ? [] : [
    wrapAppSandboxFileTool(createReadToolDefinition(cwd), 'read', cwd, initConfig.bundledSkillsDir),
    wrapAppSandboxFileTool(createEditToolDefinition(cwd), 'edit', cwd, initConfig.bundledSkillsDir),
    wrapAppSandboxFileTool(createWriteToolDefinition(cwd), 'write', cwd, initConfig.bundledSkillsDir),
    wrapAppSandboxFileTool(createLsToolDefinition(cwd), 'ls', cwd, initConfig.bundledSkillsDir),
  ]) : [
    createReadToolDefinition(cwd),
    createBashToolDefinition(cwd),
    createEditToolDefinition(cwd),
    createWriteToolDefinition(cwd),
    createGrepToolDefinition(cwd),
    createFindToolDefinition(cwd),
    createLsToolDefinition(cwd),
  ];
  // POO-481 (plan §1/§4 U2): the worker-built-in task-list tool — full and
  // app-sandbox policies register it, managed-file-only (Polo CLI) never
  // does, and the planTool flag is the whole-feature rollback switch.
  if (TURN_RUNTIME_FLAGS.planTool && !managed) {
    builtinDefs.push(createTodoToolDefinition(applyTodoThroughStore));
  }
  const proxyTools = managed ? [] : buildProxyTools();
  const wrappedAll = wrapToolsWithHooks([...builtinDefs, ...webTools, ...proxyTools]);
  const toolAllowlist = wrappedAll.map(t => t.name);
  debugLog(`Session tools: ${builtinDefs.length} builtin + ${webTools.length} web + ${proxyTools.length} proxy = ${wrappedAll.length} total`);

  const appSandboxResources = appSandbox
    ? managedResources({
        bundledSkills: initConfig.bundledSkillsDir
          ? loadSandboxedBundledSkills(initConfig.bundledSkillsDir)
          : [],
        appendSystemPrompt: [
          APP_SANDBOX_TOOL_UNSUPPORTED,
          ...(initConfig.compactionInstructions
            ? [`<compaction_instructions>\n${initConfig.compactionInstructions}\n</compaction_instructions>`]
            : []),
        ],
      })
    : undefined;

  // Build session options
  const sessionOptions: CreateAgentSessionOptions = {
    cwd,
    ...(managed ? managedResources() : appSandboxResources ? appSandboxResources : {}),
    authStorage,
    modelRegistry,
    customTools: wrappedAll,
    tools: toolAllowlist,
    ...(appSandbox && toolAllowlist.length === 0 ? { noTools: 'all' as const } : {}),
  };

  // Extension isolation: set agentDir to a temp directory under session path
  // to prevent loading global Pi extensions from ~/.pi/agent
  if (initConfig.sessionPath) {
    const agentDir = initConfig.agentDir || join(initConfig.sessionPath, '.pi-agent');
    mkdirSync(agentDir, { recursive: true });
    sessionOptions.agentDir = agentDir;


    // Session resume: use a per-Polo AI-session directory so the Pi SDK can
    // persist and resume its own session across subprocess restarts.
    // continueRecent() loads the existing session if one exists, otherwise
    // creates a new one — so this handles both first-run and resume.
    const sessionDir = join(initConfig.sessionPath, '.pi-sessions');
    mkdirSync(sessionDir, { recursive: true });

    if (initConfig.branchFromSessionPath) {
      // Branching: fork from the parent session's Pi session file.
      // Branches must not silently degrade to fresh sessions.
      const parentPiSessionDir = join(initConfig.branchFromSessionPath, '.pi-sessions');
      const parentPiSessionFile = findMostRecentSessionFile(parentPiSessionDir);
      if (!parentPiSessionFile) {
        throw new Error(`Pi branch preflight failed: no parent Pi session file found in ${parentPiSessionDir}`);
      }

      debugLog(`Forking Pi session from parent: ${parentPiSessionFile}`);
      const forkedSessionManager = PiSessionManager.forkFrom(parentPiSessionFile, cwd, sessionDir);

      // Strict branch cutoff: move leaf to the selected parent entry if provided.
      // This is Pi's equivalent of Claude resumeSessionAt.
      if (initConfig.branchFromSdkTurnId) {
        const anchorId = initConfig.branchFromSdkTurnId;
        const anchorEntry = forkedSessionManager.getEntry(anchorId);
        if (!anchorEntry) {
          throw new Error(`Pi branch preflight failed: branch anchor not found: ${anchorId}`);
        }
        forkedSessionManager.branch(anchorId);
        debugLog(`Applied Pi branch cutoff at entry: ${anchorId}`);
      }

      sessionOptions.sessionManager = forkedSessionManager;
    } else {
      sessionOptions.sessionManager = PiSessionManager.continueRecent(cwd, sessionDir);
    }

  }

  // Set model if specified
  // POO-439: pin Polo's retry policy on the session's settings manager —
  // conversation-layer auto-retry OFF, model-call layer at most 2 SDK
  // retries (the SDKs' 0.5s doubling backoff). The two retry methods are
  // own properties on the instance, so createAgentSession's internal
  // reload() and any later setter cannot lose them; nothing is written to
  // the settings files.
  sessionOptions.settingsManager = createPoloRetrySettingsManager(cwd, sessionOptions.agentDir, activeCompactionModel);
  // POO-479 unit 3: the runtime reads the LIVE compaction threshold inputs
  // (retry-policy.ts keeps the pin; POO-569 B0: the threshold value itself
  // derives per model through activeThresholdReserveTokens below).
  mainSettingsManager = sessionOptions.settingsManager;
  if (initConfig.model) {
    try {
      const piModel = resolveRuntimePiModel(modelRegistry, initConfig.model, initConfig.piAuth?.provider, shouldPreferCustomEndpoint());
      if (piModel) {
        // Verify resolved model's provider is compatible with the authenticated provider.
        // Without this, a model that resolves to a different provider (e.g. azure-openai-responses
        // when authed as github-copilot) would cause "No API key found" at runtime.
        const resolvedProvider = (piModel as any)?.provider;
        const isCompatible = !initConfig.piAuth ||
          resolvedProvider === initConfig.piAuth.provider ||
          resolvedProvider === 'custom-endpoint';
        if (isCompatible) {
          sessionOptions.model = piModel;
          setInterceptorApiHints(piModel as { api?: string; provider?: string; baseUrl?: string });
        } else {
          debugLog(`Model ${initConfig.model} resolved to incompatible provider ${resolvedProvider} (expected ${initConfig.piAuth!.provider}), skipping`);
          setInterceptorApiHints(undefined);
        }
      } else {
        setInterceptorApiHints(undefined);
      }
    } catch {
      debugLog(`Could not resolve Pi model: ${initConfig.model}`);
      setInterceptorApiHints(undefined);
    }
  } else {
    setInterceptorApiHints(undefined);
  }

  // Set thinking level
  const piThinkingLevel = THINKING_TO_PI[initConfig.thinkingLevel as keyof typeof THINKING_TO_PI];
  if (piThinkingLevel) {
    sessionOptions.thinkingLevel = piThinkingLevel;
    // POO-435 (review R2): record the Polo-resolved level so it can be
    // replayed after setModel (see lastPoloThinkingLevel).
    lastPoloThinkingLevel = piThinkingLevel;
  }

  // Create the session — tools flow through customTools + allowlist (see comment above).
  const { session } = await createAgentSession(sessionOptions);
  piSession = session;

  // POO-479 unit 1: explicit registered output limit on every model request.
  // POO-479 unit 3: the main session's wrapper feeds the turn runtime bridge
  // (watchdogs + downgrade counter); ephemeral sessions stay logging-only.
  // POO-480 unit 7: the main session's policy is kept for the turn runtime's
  // thinking-only raise ladder (nextRaise / setNextRequestMaxTokens).
  mainSessionOutputLimitPolicy = installPoloOutputLimit(session, turnRuntimeBridgeHooks());

  // POO-568 A3: pressure-triggered microcompact (自动瘦身). Installed AFTER
  // the output-limit wrap so the transform runs UPSTREAM of it (a transparent
  // ladder resend reuses the already-transformed request copy — the
  // deterministic placeholders keep those bytes identical). The install gates
  // are the engineering flag, an explicit app-sandbox exclusion (review P2-8:
  // today's off state relies on app-sandbox not setting the switch — that
  // must not depend on a missing field) and a NON-EMPTY sessionPath (review
  // P1-4: join('', 'long_responses') is a relative path — files would land in
  // the worker's cwd). The OPERATIONAL switch is judged PER REQUEST inside the
  // transform (deps.enabled → runtimeCompactionAutomation, review P1-3), so a
  // mid-run admin flip takes effect from the next TURN (the value refreshes
  // when each prompt message arrives, review round 2 P2-2); off → the
  // untouched context object goes out (byte-identical to before).
  if (
    TURN_RUNTIME_FLAGS.compactionAutomation
    && initConfig?.toolExecutionPolicy !== 'app-sandbox'
    && !!initConfig?.sessionPath
  ) {
    installMicrocompactStream(session, {
      contextWindow: () => piSession?.agent.state.model?.contextWindow ?? 0,
      reserveTokens: () => activeThresholdReserveTokens(),
      writeClearedResult: createClearedResultWriter(initConfig.sessionPath),
      enabled: () => runtimeCompactionAutomation,
      onCleared: info => {
        appendCompactionEvent(piSession, {
          kind: 'microcompact',
          clearedToolCallIds: info.clearedToolCallIds,
          files: info.files,
          tokensSaved: info.tokensSaved,
        });
      },
    });
  }

  // POO-435 (review R3): watch the session's PUBLIC event stream for
  // compaction lifecycle events and pin the compaction summary to thinking
  // off (see handleCompactionThinkingPin). This subscription lives for the
  // whole session — it fires whenever a compaction runs (manual /compact;
  // since POO-479 unit 2 engine auto-compaction is pinned OFF, so it can no
  // longer fire inside a prompt turn).
  if (unsubscribeCompactionPin) {
    unsubscribeCompactionPin();
  }
  compactionPinnedLevel = null;
  unsubscribeCompactionPin = session.subscribe(event => handleCompactionThinkingPin(event, session));

  proxyToolRegistry.markConsumed();
  debugLog(`Created Pi session: ${session.sessionId} (${wrappedAll.length} tools)`);

  // Notify main process of session ID
  send({ type: 'session_id_update', sessionId: session.sessionId });

  return session;
}


// ============================================================
// App Sandbox Path Isolation (POO-242)
// ============================================================

function isInsideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + sep);
}

function normalizeAgainstRoot(candidate: string, rawRoot: string, realRoot: string): string | null {
  if (isInsideRoot(candidate, realRoot)) return candidate;
  const resolvedRawRoot = resolve(rawRoot);
  if (isInsideRoot(candidate, resolvedRawRoot)) {
    const rel = relative(resolvedRawRoot, candidate);
    return rel ? join(realRoot, rel) : realRoot;
  }
  return null;
}

function assertNoSymlinkSegments(root: string, target: string, rawDisplay: string): void {
  const rel = relative(root, target);
  if (!rel || rel === '.') return;
  const segments = rel.split(sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const stats = lstatSync(current);
      if (stats.isSymbolicLink()) {
        throw new Error(`APP_SANDBOX_SYMLINK_FORBIDDEN: "${rawDisplay}" traverses a symbolic link`);
      }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'ENOENT') {
        // Remaining segments do not exist on disk yet — no symlink can exist beyond ENOENT.
        break;
      }
      throw error;
    }
  }
}

function assertAppSandboxPath(
  rawPath: unknown,
  options: { cwd: string; bundledSkillsDir?: string | null; mode: 'read' | 'write' | 'edit' | 'ls' },
): string {
  mkdirSync(options.cwd, { recursive: true });
  const realCwd = realpathSync(options.cwd);
  let realSkillsDir: string | null = null;
  if (options.mode === 'read' && options.bundledSkillsDir) {
    try {
      const stats = lstatSync(options.bundledSkillsDir);
      if (!stats.isSymbolicLink() && stats.isDirectory()) {
        realSkillsDir = realpathSync(options.bundledSkillsDir);
      }
    } catch {
      realSkillsDir = null;
    }
  }

  let raw: string;
  if (options.mode === 'ls' && (rawPath === undefined || rawPath === '')) {
    raw = '.';
  } else if (typeof rawPath === 'string' && rawPath.length > 0) {
    raw = rawPath;
  } else {
    throw new Error(`APP_SANDBOX_PATH_INVALID: "${options.mode}" requires a non-empty path`);
  }

  if (raw.includes('\0')) {
    throw new Error('APP_SANDBOX_PATH_INVALID: Null byte in path is forbidden');
  }

  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(realCwd, raw);
  const inCwd = normalizeAgainstRoot(candidate, options.cwd, realCwd);
  if (inCwd) {
    assertNoSymlinkSegments(realCwd, inCwd, raw);
    return inCwd;
  }
  if (realSkillsDir && options.bundledSkillsDir) {
    const inSkills = normalizeAgainstRoot(candidate, options.bundledSkillsDir, realSkillsDir);
    if (inSkills) {
      assertNoSymlinkSegments(realSkillsDir, inSkills, raw);
      return inSkills;
    }
  }
  throw new Error(
    `APP_SANDBOX_PATH_OUTSIDE_BOUNDARY: "${raw}" is outside allowed app-sandbox ${options.mode === 'read' ? 'cwd / bundledSkillsDir' : 'cwd'}`,
  );
}

function wrapAppSandboxFileTool(
  tool: ToolDefinition<any, any>,
  mode: 'read' | 'write' | 'edit' | 'ls',
  cwd: string,
  bundledSkillsDir?: string | null,
): ToolDefinition<any, any> {
  const originalExecute = tool.execute;
  return {
    ...tool,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const obj = (params && typeof params === 'object' ? { ...(params as Record<string, unknown>) } : {}) as Record<string, unknown>;
      const rawPath = obj.path ?? obj.file_path;
      const safePath = assertAppSandboxPath(rawPath, { cwd, bundledSkillsDir, mode });
      obj.path = safePath;
      if ('file_path' in obj) obj.file_path = safePath;
      return originalExecute(toolCallId, obj, signal, onUpdate, ctx);
    },
  };
}

// ============================================================
// Tool Wrapping (Permission Enforcement + Large Response Summarization)
// ============================================================

/**
 * Shared permission enforcement for both coding tools and proxy tools.
 * Checks mode-manager rules and, in Ask mode, prompts the user via the
 * pending-permissions handshake. Throws on deny or block.
 */
/**
 * Send pre_tool_use_request to main process and wait for response.
 * Returns the (potentially modified) input if approved, throws if blocked.
 * All permission checking, transforms, and source activation happen in the main process.
 */
async function requestPreToolUseApproval(
  sdkToolName: string,
  input: Record<string, unknown>,
  toolCallId?: string,
  originalTurn: PromptTurnContext = promptTurns.capture(),
): Promise<Record<string, unknown>> {
  promptTurns.assert(originalTurn);
  const requestId = `pi-ptu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  send({
    type: 'pre_tool_use_request',
    canonicalTurnId: originalTurn.turnId,
    requestId,
    toolName: sdkToolName,
    ...(toolCallId ? { toolCallId } : {}),
    input,
  });

  const response = await new Promise<{ action: string; input?: Record<string, unknown>; reason?: string }>((resolve) => {
    pendingPreToolUse.set(requestId, { resolve });
  });

  if (response.action === 'block') {
    throw new Error(response.reason || `Tool "${sdkToolName}" is not allowed`);
  }

  promptTurns.assert(originalTurn);

  return response.action === 'modify' && response.input ? response.input : input;
}

function wrapToolsWithHooks(tools: ToolDefinition<any, any>[]): ToolDefinition<any, any>[] {
  return tools.map(tool => wrapSingleTool(tool));
}

/**
 * POO-480 review P3-5: the AUTHORITATIVE truncated-call check, made at
 * EXECUTE time against the live agent state. The plan Q5 shape — the LAST
 * content block of a `length`-stopped assistant is the call whose JSON
 * arguments were cut mid-stream (Pi repairs cut JSON into valid objects; the
 * gate is what stops it). Reading `agent.state.messages` here removes the
 * microtask-order dependency on the message_end-time record (the agent loop
 * executes the tool batch only after the assistant message is appended, so
 * the live state is settled by then); the runtime's recorded ids remain the
 * prefetch-skip surface (the prefetch decision runs at message_end dispatch,
 * BEFORE appendMessage, where the live state would still show the previous
 * message).
 */
function isTruncatedToolCallLive(toolCallId: string | undefined): boolean {
  if (toolCallId === undefined) return false;
  const messages = piSession?.agent.state.messages;
  const last = messages?.at(-1) as
    | { role?: string; stopReason?: string; content?: Array<{ type?: string; id?: string }> }
    | undefined;
  if (!last || last.role !== 'assistant' || last.stopReason !== 'length') return false;
  const lastBlock = Array.isArray(last.content) ? last.content.at(-1) : undefined;
  return lastBlock?.type === 'toolCall' && lastBlock.id === toolCallId;
}

// POO-425 rule 11: when macOS itself (TCC) refused access, one explanatory
// hint is APPENDED to the tool outcome — output is never rewritten, exit
// codes never change, no retry. Computed once; home/homeReal do not change
// for the life of this subprocess. Review r2 低-10: when the default context
// cannot be computed (homedir() throws) it stays null — no hint, no throw.
let systemPermissionHintCtx: SystemPermissionHintContext | null = null;
let systemPermissionHintCtxResolved = false;
function getSystemPermissionHintCtx(): SystemPermissionHintContext | null {
  if (!systemPermissionHintCtxResolved) {
    systemPermissionHintCtx = defaultSystemPermissionHintContext();
    systemPermissionHintCtxResolved = true;
  }
  return systemPermissionHintCtx;
}

function wrapSingleTool(tool: ToolDefinition<any, any>): ToolDefinition<any, any> {
  const originalExecute = tool.execute;
  // POO-361: the tool's OWN root property names, read BEFORE the widening
  // adds the Polo AI metadata keys. Passed to stripPoloAiMetadata as
  // declaredKeys so a third-party Pi tool that legitimately declares
  // `intent`/`displayName` keeps receiving it (declared keys win, rule 02);
  // built-in Pi tools declare none, so all four spellings are stripped.
  const toolProperties = (tool.parameters as Record<string, unknown> | undefined)?.properties;
  const toolDeclaredKeys: readonly string[] | undefined =
    toolProperties && typeof toolProperties === 'object' && !Array.isArray(toolProperties)
      ? Object.keys(toolProperties as Record<string, unknown>)
      : undefined;
  // undefined = the schema shape is unreadable (allOf / no properties). We
  // cannot tell declared keys from metadata there, so stripping is SKIPPED
  // for such tools — a third-party tool that really declares `intent`
  // keeps receiving it; metadata keys it failed to declare will be (wrongly)
  // validated upstream instead of silently eaten. Review finding, 2026-12-14.
  const parameters = allowPoloAiMetadataProperties(tool.parameters);

  const wrappedExecute: ToolDefinition<any, any>['execute'] = async (
    toolCallId,
    params,
    signal,
    onUpdate,
    ctx,
  ) => {
    // POO-480 unit 7: a truncated tool call is NEVER executed (Pi repairs cut
    // JSON args into valid objects) — stop with the FIXED error text BEFORE
    // the permission handshake, so the user is never asked to approve a call
    // that will not run. POO-480 review P2-1: the gate fires a THROW, not a
    // returned error result — pi-agent-core marks the tool_result isError
    // only when execute throws, so a returned result showed the blocked call
    // as a SUCCESS to the model and the UI. The model-visible text is the
    // same fixed string either way (the SDK wraps the message verbatim).
    // Safety behaviour, not gated by autoContinue. P3-5: the gate decides on
    // the live execute-time check first.
    if (toolTruncationGate.intercept(toolCallId, isTruncatedToolCallLive(toolCallId))) {
      throw new Error(INCOMPLETE_TOOL_ARGS_RESULT);
    }
    const originalTurn = promptTurns.capture();
    const sdkToolName = PI_TOOL_NAME_MAP[tool.name] || tool.name;
    let inputObj: Record<string, unknown> = { ...(params as Record<string, unknown>) };

    // Extract intent before main process strips metadata (used for summarization)
    const intent = typeof inputObj._intent === 'string' ? inputObj._intent : undefined;

    // Normalize Pi SDK parameter names: path → file_path
    if ((sdkToolName === 'Write' || sdkToolName === 'Edit' || sdkToolName === 'MultiEdit' || sdkToolName === 'NotebookEdit')
        && typeof inputObj.path === 'string' && !inputObj.file_path) {
      inputObj = { ...inputObj, file_path: inputObj.path };
    }

    // Send to main process for permission checking + transforms.
    // In `app-sandbox`, built-in file tools are path-jailed in-worker and proxy tools
    // are validated/executed directly by Main via `tool_execute_request`, so interactive
    // pre-tool-use approval is skipped.
    if (initConfig?.toolExecutionPolicy !== 'app-sandbox') {
      inputObj = await requestPreToolUseApproval(sdkToolName, inputObj, toolCallId, originalTurn);
    }
    inputObj = sanitizeShellToolInput(
      sdkToolName,
      inputObj,
      initConfig?.credentialIsolation === true,
    );

    // Metadata is for Polo AI UI only. Keep a final defensive strip here so the
    // upstream Pi tool implementation always receives clean executable args,
    // even if a future pre-tool-use path returns `allow` without modification.
    // Declared keys win: the tool's own `intent`/`displayName` is business
    // data and survives the strip (POO-361 rule 02).
    if (toolDeclaredKeys !== undefined) {
      inputObj = stripPoloAiMetadata(inputObj, toolDeclaredKeys);
    }

    // Execute original tool with (potentially modified) input
    promptTurns.assert(originalTurn, signal);
    let result: AgentToolResult<any>;
    try {
      result = await originalExecute(toolCallId, inputObj, signal, onUpdate, ctx);
    } catch (error) {
      // POO-425 rule 11 (review r2 中-2): the throw path IS the judgment path
      // for bash failures (non-zero exits throw). macOS refused access itself
      // (TCC) → rethrow with one hint APPENDED to the original message; the
      // SDK wraps this into the usual isError result. Same output, same
      // failure, extra context only.
      if (initConfig?.toolExecutionPolicy !== 'app-sandbox') {
        const message = error instanceof Error ? error.message : String(error);
        const hint = buildSystemPermissionHint(sdkToolName, inputObj, message, getSystemPermissionHintCtx());
        if (hint) {
          throw new Error(`${message}\n\n${hint}`);
        }
      }
      throw error;
    }

    // POO-534: feed the per-turn output tracker (written/read paths,
    // delegate & generate_app marks) — observation only, the result is
    // untouched here. Runs for EVERY tool result, all execution policies.
    // F1: the delegate branch needs the result TEXT (the settlement rides
    // in-band with isError=false), so the text joins BEFORE the observation.
    const resultText = result.content
      .filter((c): c is PiTextContent => c.type === 'text')
      .map(c => c.text)
      .join('');

    {
      const detailsForTracking = result.details as { isError?: unknown } | null | undefined;
      noteTurnToolObservation(sdkToolName, inputObj, detailsForTracking?.isError === true, resultText);
    }

    // --- Post-execute: large response summarization ---

    // Source the active model's contextWindow each call so the threshold
    // tracks set_model mid-session, not the model that was active at session
    // creation. Falls back to the fixed default when the model isn't set yet.
    const modelContextWindow = piSession?.agent.state.model?.contextWindow;
    if (estimateTokens(resultText) > tokenLimitFor(modelContextWindow) && initConfig) {
      if (initConfig.toolExecutionPolicy === 'app-sandbox') {
        // In app-sandbox, never write long_responses/ outside the sandbox or spawn
        // an unbilled mini completion; truncate strictly in memory.
        const maxBytes = 65_536;
        const buf = Buffer.from(resultText, 'utf8');
        const truncated = buf.byteLength > maxBytes
          ? `${buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '')}\n[output truncated in app-sandbox]`
          : resultText;
        return {
          content: [{ type: 'text', text: truncated }],
          details: result.details,
        };
      }
      try {
        const sessionPath = initConfig.sessionPath;

        // POO-568 A1 (envelope mode): with the automation switch on, the mini
        // model is NOT billed for a summary (裁决 1) — no summarize callback
        // means handleLargeResponse falls back to the existing preview+path
        // formatting. The switch is the RUNTIME value (review P1-3: refreshed
        // by every prompt — not the init snapshot), and a NON-EMPTY
        // sessionPath is required (review P1-4: an empty one would save the
        // envelope to a RELATIVE path in the worker's cwd). Switch off (or no
        // session path) = byte-identical to the previous behaviour.
        const envelopeMode = TURN_RUNTIME_FLAGS.compactionAutomation
          && runtimeCompactionAutomation
          && !!initConfig.sessionPath;

        const largeResult = await handleLargeResponse({
          text: resultText,
          sessionPath,
          context: {
            toolName: sdkToolName,
            input: inputObj,
            intent,
            userRequest: currentUserMessage,
          },
          ...(envelopeMode ? {} : { summarize: runMiniCompletion }),
          contextWindow: modelContextWindow,
        });

        if (largeResult) {
          // POO-568 A1: envelope mode attaches a structured marker (details
          // ride through to the toolResult unchanged) and records the save in
          // the session jsonl (polo.compaction-event, CEV-04/06). Only when
          // the file actually landed — a failed save leaves no path to point
          // at, so no marker and no event.
          if (envelopeMode && largeResult.filePath) {
            const poloEnvelope = {
              path: largeResult.filePath,
              bytes: Buffer.byteLength(resultText, 'utf8'),
              estTokens: estimateTokensDensityAware(resultText),
              toolName: sdkToolName,
            };
            appendCompactionEvent(piSession, { kind: 'envelope', ...poloEnvelope });
            const baseDetails = result.details
              && typeof result.details === 'object'
              && !Array.isArray(result.details)
              ? result.details as Record<string, unknown>
              : undefined;
            return {
              content: [{ type: 'text', text: largeResult.message }],
              details: { ...baseDetails, poloEnvelope },
            };
          }
          return {
            content: [{ type: 'text', text: largeResult.message }],
            details: result.details,
          };
        }
      } catch (error) {
        debugLog(
          `Large response handling failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // POO-425 rule 11 (review r2 中-2): tools that RETURN an error result
    // instead of throwing only get the hint when the result is explicitly
    // failure-marked — the repo's `details: { isError: true }` convention
    // (proxy tools' prefetch misses and tool_execute failures). Normal
    // stdout/stderr output is NEVER
    // scanned, so a successful command that merely mentions "permission
    // denied" cannot hint. One appended text item AFTER the large-response
    // handling; the original content is never rewritten.
    if (initConfig?.toolExecutionPolicy !== 'app-sandbox') {
      const details = result.details as { isError?: unknown } | null | undefined;
      if (details?.isError === true) {
        const hint = buildSystemPermissionHint(sdkToolName, inputObj, resultText, getSystemPermissionHintCtx());
        if (hint) {
          return {
            content: [...result.content, { type: 'text', text: hint }],
            details: result.details,
          };
        }
      }
    }

    // POO-534 出场① (plan §3.6): one FIXED hint appended to a SUCCESSFUL
    // read-tool result when this turn crosses the batch threshold — the same
    // wrapper-append surface `buildSystemPermissionHint` uses (output is
    // never rewritten; one appended text item at the very end). Gated by the
    // shared pure judgment (threshold from DELEGATE_RUNTIME; never fires
    // without the delegate tool or after a delegate call; once per turn).
    const batchNudge = maybeBatchDelegateNudge(sdkToolName);
    if (batchNudge) {
      return {
        content: [...result.content, { type: 'text', text: batchNudge }],
        details: result.details,
      };
    }

    return result;
  };

  return {
    ...tool,
    parameters,
    execute: wrappedExecute,
  };
}

// ============================================================
// Proxy Tools (tools executed in main process)
// ============================================================

function buildProxyTools(): ToolDefinition<any, any>[] {
  const proxyToolDefs = proxyToolRegistry.tools;
  debugLog(`Building proxy tools from ${proxyToolDefs.length} definitions: ${proxyToolDefs.map(t => t.name).join(', ')}`);

  return proxyToolDefs.map<ToolDefinition<any, any>>(def => ({
    name: def.name,
    label: def.name
      .replace(/^mcp__.*?__/, '')
      .replace(/_/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2'),
    description: def.description,
    // Pi SDK omits tools without promptSnippet from the system prompt's
    // "Available tools" section, making them invisible to the LLM.
    // Derive a snippet from the description so proxy tools are listed.
    promptSnippet: def.description.length > 200
      ? def.description.slice(0, 197) + '...'
      : def.description,
    parameters: def.inputSchema,
    execute: async (
      toolCallId: string,
      params: any,
      signal?: AbortSignal,
    ): Promise<AgentToolResult<any>> => {
      // POO-480 unit 7: a truncated proxy tool call never reaches the main
      // process (the prefetch was already skipped for its id) — stop with the
      // FIXED error text before the permission handshake. POO-480 review
      // P2-1: THROW (not a returned error result) so the SDK marks the tool
      // result isError=true; P3-5: the gate decides on the live check.
      if (toolTruncationGate.intercept(toolCallId, isTruncatedToolCallLive(toolCallId))) {
        throw new Error(INCOMPLETE_TOOL_ARGS_RESULT);
      }
      const originalTurn = promptTurns.capture();
      // Check speculative prefetch cache first (parallel call_llm optimization).
      // If this tool was prefetched on message_end, the request is already in-flight —
      // just await the result instead of sending a duplicate request.
      const prefetched = prefetchCache.get(toolCallId);
      if (prefetched) {
        prefetchCache.delete(toolCallId);
        debugLog(`Prefetch cache hit for ${def.name} (toolCallId: ${toolCallId})`);
        const result = await prefetched;
        promptTurns.assert(originalTurn, signal);
        return {
          content: [{ type: 'text', text: result.content }],
          details: result.isError ? { isError: true } : undefined,
        };
      }

      const inputObj = params as Record<string, unknown>;

      // Permission checking via main process (skipped in app-sandbox where Main validates tool_execute_request directly)
      const approvedInput = initConfig?.toolExecutionPolicy === 'app-sandbox'
        ? inputObj
        : await requestPreToolUseApproval(def.name, inputObj, toolCallId, originalTurn);

      // Execute via main process
      const requestId = `proxy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      promptTurns.assert(originalTurn, signal);
      send({
        type: 'tool_execute_request',
        canonicalTurnId: originalTurn.turnId,
        requestId,
        toolCallId,
        toolName: def.name,
        args: approvedInput,
      });

      const result = await new Promise<{ content: string; isError: boolean }>((resolve) => {
        pendingToolExecutions.set(requestId, { resolve });
      });
      promptTurns.assert(originalTurn, signal);

      return {
        content: [{ type: 'text', text: result.content }],
        details: result.isError ? { isError: true } : undefined,
      };
    },
  }));
}

// ============================================================
// LLM Query (ephemeral session for call_llm + mini completions)
// ============================================================

async function queryLlm(
  request: LLMQueryRequest,
  hooks?: {
    /** Registers the cancellation handle for the in-flight query (called once the ephemeral session exists). */
    onStarted?: (cancel: () => void) => void;
    /** Clears the cancellation handle once the query loop has exited. */
    onCancelled?: () => void;
    /**
     * POO-134 verification isolation: build a bare-completion session — no
     * built-in tools, no extensions, no global/project settings discovery.
     */
    isolation?: 'no-tools';
    /** R2 B5 (escalated tier): override the pinned-off helper thinking for THIS query. */
    thinkingLevelOverride?: 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    /**
     * POO-533 信封字段（LLMQueryRequest 形状不变）：思考档位与严格型号。
     * strictModel 为真时模型不兼容/解析不到直接失败（不回退）——型号是
     * 主进程档位解析的结果，静默替换违反 Q14。
     */
    thinkingLevel?: string;
    strictModel?: boolean;
  },
): Promise<LLMQueryResult> {
  if (!initConfig) throw new Error('Cannot run queryLlm: init not received');

  debugLog('[queryLlm] Starting');

  // Pick mini model. If the configured miniModel uses a different provider than
  // what the user authenticated with (e.g. gemini-2.5-pro when only anthropic
  // credentials exist), fall back to the default summarization model which uses
  // the same provider family.
  let model = request.model ?? initConfig.miniModel ?? getDefaultSummarizationModel();

  // Create authenticated registry upfront — used by both the provider guard and the ephemeral session.
  const { authStorage, modelRegistry } = createAuthenticatedRegistry();

  const piAuthProvider = initConfig.piAuth?.provider;

  // If piAuth is set, ensure the mini model uses the same provider.
  // Pi SDK will fail with "No API key found" if the model requires a different provider.
  // Exception: 'custom-endpoint' provider is always compatible because it has its own
  // API key configured via resolveCustomEndpointApiKey() and doesn't use authStorage.
  if (initConfig.piAuth) {
    const authProvider = initConfig.piAuth.provider;
    const bareModel = model.startsWith('pi/') ? model.slice(3) : model;
    const resolved = resolveRuntimePiModel(modelRegistry, bareModel, authProvider, shouldPreferCustomEndpoint());
    const resolvedProvider = (resolved as any)?.provider;
    const isCompatible = resolvedProvider === authProvider || resolvedProvider === 'custom-endpoint';
    if (!resolved || !isCompatible || isDeniedMiniModelId(model, piAuthProvider)) {
      // POO-533: strictModel 取代静默回退——档位解析出的型号不兼容时直接
      // 失败并如实报型号，不换型号。
      if (hooks?.strictModel) {
        throw new Error(
          `[queryLlm] strict model "${model}" is not available for provider "${authProvider}" (resolved: ${resolvedProvider ?? 'unresolvable'}) — not falling back`,
        );
      }
      // Anthropic: keep Haiku (the cheap/fast mini). For every other provider
      // Haiku is unresolvable, so walk PI_PREFERRED_DEFAULTS for a model that
      // actually works under the user's auth.
      const providerDefault = authProvider === 'anthropic'
        ? undefined
        : pickProviderAppropriateMiniModel(authProvider, modelRegistry, shouldPreferCustomEndpoint());
      const fallback = providerDefault ?? getDefaultSummarizationModel();
      debugLog(`[queryLlm] Model ${bareModel} incompatible with ${authProvider} (resolved: ${resolvedProvider}), falling back to ${fallback}`);
      model = fallback;
    }
  }

  const runQueryWithModel = async (modelId: string): Promise<string> => {
    debugLog(`[queryLlm] Using model: ${modelId}`);

    // Resolve model — fail fast if unresolvable so we don't let the Pi SDK
    // fall back to its own internal default (which may require a provider
    // the user hasn't authenticated with, surfacing as a misleading
    // "No API key found for <provider>" error).
    const piModel = resolveRuntimePiModel(modelRegistry, modelId, initConfig!.piAuth?.provider, shouldPreferCustomEndpoint());
    if (!piModel) {
      throw new Error(
        `Could not resolve mini model "${modelId}" for provider "${initConfig!.piAuth?.provider ?? '(unknown)'}"`,
      );
    }

    // Create minimal ephemeral session
    const ephemeralOptions: CreateAgentSessionOptions = {
      cwd: resolvedCwd(),
      ...(initConfig?.toolExecutionPolicy === 'managed-file-only' || initConfig?.toolExecutionPolicy === 'app-sandbox' ? managedResources() : {}),
      authStorage,
      modelRegistry,
      tools: [],
      sessionManager: PiSessionManager.inMemory(),
      model: piModel,
      // POO-435 (review M4): helper calls (mini completions for titles /
      // summaries, call_llm queries) stay pinned to thinking off — without
      // this the pi default ('medium') leaks into every auxiliary call.
      // R2 B5: the escalated judge tier overrides the pin for its own call;
      // otherwise the POO-533 envelope thinking applies (换脑的思考按策略解析，BD-07);
      // else the pinned-off helper default.
      thinkingLevel: THINKING_TO_PI[(hooks?.thinkingLevelOverride ?? hooks?.thinkingLevel ?? HELPER_THINKING_LEVEL) as keyof typeof THINKING_TO_PI] ?? THINKING_TO_PI[HELPER_THINKING_LEVEL],
    };

    // POO-134 verification isolation: `tools: []` alone is only an allowlist —
    // the SDK would still discover global extensions/settings from ~/.pi/agent.
    // `noTools: 'all'` is the explicit suppression mode, and a dedicated empty
    // agentDir under the session path stops global extension discovery. The
    // system prompt is force-overridden below, so no project context leaks in.
    if (hooks?.isolation === 'no-tools') {
      ephemeralOptions.noTools = 'all';
      ephemeralOptions.tools = [];
      const sessionPath = initConfig?.sessionPath;
      const isolatedAgentDir = sessionPath ? join(sessionPath, '.pi-agent-verify') : undefined;
      if (isolatedAgentDir) {
        mkdirSync(isolatedAgentDir, { recursive: true });
        ephemeralOptions.agentDir = isolatedAgentDir;
      }
    }

    // POO-439: the ephemeral (mini-completion) sessions get the SAME pinned
    // retry policy as the main session — conversation-layer auto-retry OFF,
    // model-call layer at most 2 SDK retries — one policy everywhere, so
    // auxiliary calls cannot multiply admissions either.
    ephemeralOptions.settingsManager = createPoloRetrySettingsManager(resolvedCwd(), ephemeralOptions.agentDir);

    const { session: ephemeralSession } = await createAgentSession(ephemeralOptions);

    // POO-479 unit 1: the ephemeral session sends the registered output limit
    // explicitly too — one policy everywhere (mirror of the main-session
    // install in ensureSession).
    installPoloOutputLimit(ephemeralSession);

    // Pi SDK ignores options.model for ephemeral sessions (same issue as options.tools).
    // Explicitly set the model after creation to ensure the mini model is used.
    try {
      await ephemeralSession.setModel(piModel);
    } catch {
      debugLog(`[queryLlm] Failed to set model on ephemeral session, proceeding with default`);
    }

    debugLog(`[queryLlm] Created ephemeral session: ${ephemeralSession.sessionId}`);

    // Force the system prompt — see system-prompt-override.ts for why direct
    // assignment to `state.systemPrompt` doesn't survive `session.prompt()`.
    const promptForSession =
      request.systemPrompt ?? 'Reply with ONLY the requested text. No explanation.';
    applySystemPromptOverride(ephemeralSession, promptForSession);

    // Collect response text and errors from events
    let result = '';
    let lastError = '';
    let completionResolve: () => void;
    const completionPromise = new Promise<void>((resolve) => {
      completionResolve = resolve;
    });

    const unsub = ephemeralSession.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'message_end') {
        // Only capture assistant messages — Pi SDK emits message_end for user messages too
        const msg = event.message as {
          role?: string;
          content?: string | Array<{ type: string; text?: string }>;
          stopReason?: string;
          errorMessage?: string;
        };
        if (msg.role !== 'assistant') return;

        // Capture API errors from message_end (e.g. auth failures, model errors)
        if (msg.stopReason === 'error' && msg.errorMessage) {
          lastError = msg.errorMessage;
          debugLog(`[queryLlm] API error in message_end: ${msg.errorMessage}`);
        }

        if (typeof msg.content === 'string') {
          result = msg.content;
        } else if (Array.isArray(msg.content)) {
          result = msg.content
            .filter((c) => c.type === 'text' && c.text)
            .map((c) => c.text!)
            .join('');
        }
      }
      if (event.type === 'agent_end') {
        completionResolve();
      }
    });

    // POO-134 cancellation: aborting the ephemeral session interrupts the
    // in-flight model request; the resulting agent_end settles the promise and
    // the finally block disposes the session. The pending promise is rejected
    // with an unambiguous `queryLlm cancelled` marker so callers can tell a
    // cancellation from a model error.
    let cancelled = false;
    hooks?.onStarted?.(() => {
      cancelled = true;
      try {
        void ephemeralSession.abort();
      } catch (error) {
        debugLog(`[queryLlm] Abort failed during cancel: ${error instanceof Error ? error.message : String(error)}`);
      }
      completionResolve();
    });

    try {
      await ephemeralSession.prompt(request.prompt);
      await withTimeout(
        completionPromise,
        LLM_QUERY_TIMEOUT_MS,
        `queryLlm timed out after ${LLM_QUERY_TIMEOUT_MS / 1000}s`
      );
      debugLog(`[queryLlm] Result length: ${result.trim().length}`);

      if (cancelled) {
        hooks?.onCancelled?.();
        throw new Error('queryLlm cancelled');
      }

      // If we got no text but captured an error, throw so callers see the real issue
      if (!result.trim() && lastError) {
        throw new Error(lastError);
      }

      return result.trim();
    } finally {
      hooks?.onCancelled?.();
      unsub();
      ephemeralSession.dispose();
    }
  };

  const fallbackCandidates = [
    // Removed 'pi/gpt-5.1-codex-mini' (#596) — stale on several OpenAI catalogs.
    // The connection-configured miniModel is still tried via `initConfig.miniModel`.
    'pi/gpt-5-mini',
    initConfig.miniModel,
    getDefaultSummarizationModel(),
  ].filter((candidate): candidate is string => !!candidate && !isDeniedMiniModelId(candidate, piAuthProvider));

  const triedModels = new Set<string>();
  let currentModel = model;

  while (true) {
    triedModels.add(currentModel);
    try {
      const text = await runQueryWithModel(currentModel);
      return { text, model: currentModel };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const shouldRetry = isModelNotFoundError(errorMsg);

      if (!shouldRetry) {
        throw error;
      }

      const retryModel = fallbackCandidates.find(candidate => {
        if (triedModels.has(candidate)) return false;
        try {
          const resolved = resolveRuntimePiModel(modelRegistry, candidate, initConfig!.piAuth?.provider, shouldPreferCustomEndpoint());
          if (!resolved) return false;
          if (initConfig!.piAuth) {
            const rp = (resolved as any).provider;
            if (rp !== initConfig!.piAuth.provider && rp !== 'custom-endpoint') {
              return false;
            }
          }
          return true;
        } catch {
          return false;
        }
      });

      if (!retryModel) {
        throw error;
      }

      debugLog(`[queryLlm] Model ${currentModel} not found, retrying with ${retryModel}`);
      currentModel = retryModel;
    }
  }
}


async function runMiniCompletion(prompt: string): Promise<string | null> {
  try {
    const result = await queryLlm({ prompt });
    const text = result.text || null;
    debugLog(`[runMiniCompletion] Result: ${text ? `"${text.slice(0, 200)}"` : 'null'}`);
    return text;
  } catch (error) {
    debugLog(`[runMiniCompletion] Failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// ============================================================
// Event Handling
// ============================================================

function extractToolExecutionMetadata(args: Record<string, unknown> | undefined): ToolExecutionMetadata | undefined {
  if (!args) return undefined;

  const intent = typeof args._intent === 'string' ? args._intent : undefined;
  const displayName = typeof args._displayName === 'string' ? args._displayName : undefined;

  if (!intent && !displayName) return undefined;

  return {
    intent,
    displayName,
    source: 'interceptor',
  };
}

function handleSessionEvent(event: AgentSessionEvent, originalTurn: PromptTurnContext): void {
  try { promptTurns.assert(originalTurn); } catch { return; }
  let forwardedEvent: OutboundAgentEvent = event;

  // POO-439: message_update no longer carries the full partial-message
  // snapshot, the per-event `assistantMessageEvent.partial`, nor the
  // `*_end` events' whole-block `content` (the first re-shipped the whole
  // text per delta; the last is one shot per content block). The change
  // fields reach consumers via `assistantMessageEvent`; see
  // event-forwarding.ts for the consumer search behind this.
  if (event.type === 'message_update') {
    forwardedEvent = stripMessageSnapshot(event as Record<string, unknown>) as unknown as OutboundAgentEvent;
  }

  // Log API errors for debugging and attach provider-native turn anchor for branch cutoffs.
  if (event.type === 'message_end') {
    const msg = event.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
    if (msg?.stopReason === 'error') {
      debugLog(`API error in message_end: ${msg.errorMessage || 'unknown'}`);
    }

    if (msg?.role === 'assistant' && piSession) {
      // CRITICAL: do NOT read `getLeafId()` here.
      //
      // The Pi SDK fires `message_end` synchronously BEFORE calling
      // `appendMessage(event.message)` (see `agent-session.js:_processAgentEvent`).
      // At this moment the assistant entry does not yet exist in the
      // SessionManager — `leafId` still points at the *previous* leaf, which for
      // a plain text turn is the user message that triggered the response.
      // Recording that wrong anchor and using it for `branch()` makes the next
      // turn a sibling of the assistant message, dropping the assistant reply
      // from the LLM's view of history (polo-ai-oss#782).
      //
      // Instead, attach the SDK's message id to the forwarded event so the main
      // process can correlate this turn, then queue a microtask to read the
      // correct leaf AFTER `appendMessage` has run. The microtask drains before
      // any subsequent SDK event is dispatched, so the follow-up
      // `pi_turn_anchor` event is delivered to the main process in the right
      // order (after this `message_end`, before the next event).
      const sdkMessageId = (msg as { id?: string }).id;
      if (sdkMessageId) {
        forwardedEvent = {
          ...(event as Record<string, unknown>),
          sdkMessageId,
        } as unknown as OutboundAgentEvent;

        const sessionManagerSnapshot = piSession.sessionManager;
        queueMicrotask(() => {
          try { promptTurns.assert(originalTurn); } catch { return; }
          // Defensive: session may have been disposed between the message_end
          // emit and the microtask drain.
          if (!piSession || piSession.sessionManager !== sessionManagerSnapshot) {
            return;
          }
          const sdkTurnAnchor = sessionManagerSnapshot.getLeafId();
          if (!sdkTurnAnchor) return;
          send({
            type: 'event',
            canonicalTurnId: originalTurn.turnId,
            event: {
              type: 'pi_turn_anchor',
              sdkMessageId,
              sdkTurnAnchor,
            } as unknown as OutboundAgentEvent,
          });
        });
      }

      // Speculative prefetch: if the assistant message contains 2+ prefetchable tool calls,
      // fire all requests to the main process in parallel NOW, before executeToolCalls
      // iterates sequentially. Each proxy tool's execute() will hit the cache.
      const content = (msg as { content?: Array<{ type: string; id?: string; name?: string; arguments?: unknown }> }).content;
      if (initConfig?.toolExecutionPolicy !== 'managed-file-only' && initConfig?.toolExecutionPolicy !== 'app-sandbox' && Array.isArray(content)) {
        const prefetchableToolCalls = content.filter(
          (c): c is { type: string; id?: string; name: string; arguments?: unknown } =>
            c.type === 'toolCall' && !!c.name && isPrefetchableTool(c.name)
            // POO-480 unit 7: a prefetch EXECUTES through the main process — a
            // truncated (length-stopped) call must never fire one.
            && !toolTruncationGate.isTruncated(c.id),
        );
        // Missing/detached SDK event context cannot borrow another prompt.
        if (prefetchableToolCalls.length >= 2) {
          const firstToolName = prefetchableToolCalls[0]?.name ?? 'tool';
          debugLog(`Prefetching ${prefetchableToolCalls.length} parallel ${firstToolName} calls`);
          for (const tc of prefetchableToolCalls) {
            const requestId = `prefetch-${tc.id}`;
            const promise = new Promise<{ content: string; isError: boolean }>((resolve) => {
              pendingToolExecutions.set(requestId, { resolve });
            });
            send({
              type: 'tool_execute_request',
              canonicalTurnId: originalTurn.turnId,
              requestId,
              toolName: tc.name!,
              args: (tc.arguments ?? {}) as Record<string, unknown>,
            });
            prefetchCache.set(tc.id!, promise);
          }
        }
      }
    }
  }

  // Enrich session tool starts with canonical metadata
  if (event.type === 'tool_execution_start') {
    const toolMetadata = extractToolExecutionMetadata((event.args ?? {}) as Record<string, unknown>);
    if (toolMetadata) {
      forwardedEvent = {
        ...event,
        toolMetadata,
      };
    }
  }

  // Forward all events to main process
  send({ type: 'event', canonicalTurnId: originalTurn.turnId, event: forwardedEvent });
}

// ============================================================
// Command Handlers
// ============================================================

/**
 * POO-438: global key the interceptor bundle installs its session-dir
 * redirect under. MUST stay in sync with POLO_WARM_ADOPT_BRIDGE_GLOBAL in
 * packages/shared/src/interceptor-common.ts — this entry cannot import that
 * module (top-level log side effects, and the --require'd interceptor bundle
 * is a separate esbuild world, so an import would address a dead copy).
 */
const POLO_WARM_ADOPT_BRIDGE_GLOBAL = '__poloInterceptorSetSessionDir';

async function handleInit(msg: Extract<InboundMessage, { type: 'init' }>): Promise<void> {
  if (initConfig?.toolExecutionPolicy === 'managed-file-only' && msg.toolExecutionPolicy !== 'managed-file-only') throw new Error(MANAGED_TOOL_UNSUPPORTED);
  if (initConfig?.toolExecutionPolicy === 'app-sandbox' && msg.toolExecutionPolicy !== 'app-sandbox') throw new Error(APP_SANDBOX_TOOL_UNSUPPORTED);
  // POO-533 (H8): re-initialization terminates every in-flight brain before
  // the old session state goes away (defense in depth against a missed
  // delegate_cancel from the main process).
  delegateRunner.terminateAll('worker re-initialized');
  // Clean up any existing session from a previous init
  if (piSession) {
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    piSession.dispose();
    piSession = null;
    moduleAuthStorage = null; // Reset so createAuthenticatedRegistry() creates fresh storage
    debugLog('Cleaned up existing session for re-init');
  }

  initConfig = msg;

  // POO-568 review P1-3: the init value only SEEDS the runtime switch —
  // every subsequent prompt message refreshes it (see handleAdmittedPrompt).
  runtimeCompactionAutomation = msg.compactionAutomation === true;

  // POO-438: an adopted warm subprocess started with a placeholder environment
  // (no POLO_AI_SESSION_DIR — a prewarmed child cannot know a session dir
  // yet) and the spawner's working directory. Re-bind BOTH to THIS session
  // before anything session-scoped is derived. `process.cwd()` consumers and
  // the interceptor bundle's api-error/tool-metadata paths follow from here;
  // a fresh-spawned child is unaffected (it already carries the real dir in
  // its env and its spawn cwd matches, and re-init through this same path is
  // today's supported re-initialization contract).
  if (typeof msg.cwd === 'string' && msg.cwd.length > 0) {
    try {
      if (process.cwd() !== msg.cwd) process.chdir(msg.cwd);
    } catch (error) {
      // POO-438 (review low): a failed chdir is a HANDSHAKE FAILURE, not
      // "log and continue". Only an ADOPTED child can ever get here (a cold
      // spawn's cwd already equals msg.cwd — a deleted directory fails the
      // spawn itself). Exiting rejects the parent's init handshake, which
      // kills this child and cold-starts ONCE — the same outcome a cold
      // spawn would have produced for a vanished working directory.
      debugLog(`Failed to chdir to init cwd (fatal for this child): ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
  }
  if (msg.sessionPath) {
    // The interceptor bundle lives in a separate esbuild world and reads its
    // session dir at import time — the preload-installed bridge is the only
    // in-band channel. Absent bridge (no interceptor bundle) = nothing to
    // redirect.
    const bridge = (globalThis as unknown as Record<string, unknown>)[POLO_WARM_ADOPT_BRIDGE_GLOBAL];
    if (typeof bridge === 'function') (bridge as (dir: string) => void)(msg.sessionPath);
  }

  // POO-348 U2a: defense in depth — a fresh init always starts from the
  // registry's "unset" (no filtering) state, whatever a previous session left.
  clearActiveSessionTools();

  // POO-502: a fresh session starts with no steer bookkeeping either.
  steerAck.reset();

  // Azure OpenAI requires a tenant-specific endpoint URL.
  // The Pi SDK (via Vercel AI SDK) reads AZURE_OPENAI_BASE_URL from env.
  if (msg.piAuth?.provider === 'azure-openai-responses' && (msg.credentialProxy?.baseUrl || msg.baseUrl)) {
    process.env.AZURE_OPENAI_BASE_URL = msg.credentialProxy?.baseUrl || msg.baseUrl!;
    debugLog('Set AZURE_OPENAI_BASE_URL for active runtime endpoint');
  }

  send({
    type: 'ready',
    sessionId: null,
    // POO-502: the worker acknowledges id-bearing steers (steer_ack) and the
    // main process may fall back to steer_undelivered at turn end.
    capabilities: ['steer_ack'],
  });
}

/**
 * POO-479 review I2: the LEGACY exits (rejected at the FIFO entry, or failed
 * before the turn runtime was created) still owe the turn its exactly-once
 * `polo_turn_end` (plan §3) — emit it (outcome error, the cause in reasons)
 * BEFORE the error + synthetic agent_end so the main process sees the same
 * polo_turn_end → agent_end order a runtime-owned turn produces. A turn that
 * died before its runtime MUST still end with a terminal, never silently.
 */
function emitLegacyTurnEnd(canonicalTurnId: string, reason: string): void {
  send({
    type: 'event',
    canonicalTurnId,
    event: {
      type: 'polo_turn_end',
      outcome: 'error',
      auto: zeroAutoCounters(),
      reasons: [reason],
    } as unknown as OutboundAgentEvent,
  });
}

/**
 * POO-502: the turn-finalize steer sweep (close the gate + ack leftovers
 * `accepted:false`) must run BEFORE the turn's terminal events reach the wire
 * — the main process stops consuming the event queue at agent_end. The
 * runtime releases polo_turn_end and exactly one final agent_end through the
 * emit closures below, so intercepting those two types there covers every
 * runtime-owned exit (normal, error, abort, watchdog halt); the legacy exits
 * call closeTurn explicitly in their catch.
 */
function steerAckBeforeTerminalEvent(event: { type?: unknown }): void {
  if (event?.type === 'polo_turn_end' || event?.type === 'agent_end') {
    steerAck.closeTurn();
  }
}

async function handlePrompt(msg: Extract<InboundMessage, { type: 'prompt' }>): Promise<void> {
  // POO-479 unit 3: the turn contract starts at ADMISSION — the status goes
  // out synchronously at the entry of handlePrompt, before the FIFO wait,
  // so the main process can arm its "no motion since admitted" watchdog
  // (plan §3 worker→main).
  send({
    type: 'event',
    canonicalTurnId: msg.canonicalTurnId,
    event: { type: 'polo_turn_status', phase: 'admitted' } as unknown as OutboundAgentEvent,
  });
  // The SDK followUp queue can return before a queued prompt executes. Admit
  // FIFO here so each SDK invocation and its tools retain their own context.
  let drainEvents: (() => Promise<void>) | undefined;
  // Review N7: once the turn's runtime has settled, ITS polo_turn_end was
  // already sent — the legacy catches below must not append a second one.
  // (The legacy error + synthetic agent_end still go out: the baseline's
  // double agent_end behaviour is unchanged by the review.)
  const runtimeState = { settled: false };
  try {
    await promptTurns.run(msg.canonicalTurnId, () => handleAdmittedPrompt(msg, session => {
      // Capture this invocation's producer before it starts; the drain is the
      // FIFO settlement tail — bounded by drainDeadlineMs (unit 3), never an
      // unbounded wait.
      drainEvents = createPiPromptEventDrain(session, { deadlineMs: resolveTurnRuntimeParams().drainDeadlineMs });
    }, runtimeState), async () => { await drainEvents?.(); });
  }
  catch (error) {
    // POO-502: finalize sweep BEFORE the legacy terminal events (idempotent —
    // a settled turn already swept through its own terminal). This exit never
    // owned a turn, so in practice there is nothing to ack; the sweep only
    // guarantees no steer bookkeeping leaks past a turn boundary.
    steerAck.closeTurn();
    // Legacy exit 1 (review I2): rejected at the FIFO entry — typically a
    // queued turn aborted before its admission (its context was closed while
    // it waited behind an earlier turn). A runtime-settled turn already sent
    // its own polo_turn_end (N7): only the error + agent_end follow.
    if (!runtimeState.settled) emitLegacyTurnEnd(msg.canonicalTurnId, 'prompt_turn_rejected');
    send({ type: 'error', canonicalTurnId: msg.canonicalTurnId, message: error instanceof Error ? error.message : String(error), code: 'prompt_error' });
    send({ type: 'event', canonicalTurnId: msg.canonicalTurnId, event: { type: 'agent_end', messages: [] } });
  }
}

async function handleAdmittedPrompt(msg: Extract<InboundMessage, { type: 'prompt' }>, bindProducer: (session: AgentSession) => void, runtimeState: { settled: boolean }): Promise<void> {
  // POO-348 U2a: settle the interceptor's session-tool registry BEFORE any
  // await (the first one below is ensureSession()) so this turn's request
  // headers are filtered with this turn's resident set. Absent field →
  // "unset" (no filtering), the same state pre-U2a turns ran in.
  applyPromptActiveSessionTools(msg.activeSessionTools, proxyToolRegistry.sessionToolNames);
  // POO-568 review P1-3: refresh the operational compaction-automation
  // switch BEFORE any await — the envelope branch and the microcompact
  // transform must judge THIS turn's requests with the main process' latest
  // value, not the session-creation snapshot.
  if (msg.compactionAutomation !== undefined) {
    runtimeCompactionAutomation = msg.compactionAutomation === true;
  }
  currentUserMessage = msg.message;
  // POO-570 C1 review P1-7: adopt THIS turn's raw user text — the main
  // process sends it when hidden frames rode the message (system reminders,
  // plan reminders, …). Keyed by the exact framed message so the gatherer
  // can look the raw form up later from the persisted entries.
  if (typeof msg.rawUserText === 'string' && msg.rawUserText.length > 0) {
    rememberRawUserText(msg.message, msg.rawUserText);
  }
  // POO-569 B2: adopt THIS turn's approved-plan pin. The field rides every
  // prompt (only while the marker is set), so an absent key means the marker
  // was cleared — the previous turn's pin must not leak.
  currentTurnContextPin = msg.contextPin;
  // POO-534: a fresh turn starts with an empty output tracker (written paths,
  // read paths, delegate/generate_app marks, the once-per-turn nudge).
  resetTurnOutputTracking();
  // POO-481 (plan §4): turn admission begins the plan turn — adopt the main
  // process' `prompt.plan` record (if any) and note whether THIS turn may
  // auto-continue from the list. Absent field → continuation=false (plan §11:
  // the v0.91.0 behaviour for sessions without the field).
  ensurePlanStore().beginTurn(msg.plan, msg.canonicalTurnId);

  let runtime: TurnRuntime | null = null;
  try {
    // If proxy tools changed since last session creation, dispose and recreate.
    // This avoids calling _buildRuntime() for dynamic tool updates — instead
    // we create a fresh session via continueRecent() with all tools known upfront.
    if (proxyToolRegistry.toolsChanged && piSession) {
      debugLog('Recreating session due to tool changes');
      if (unsubscribeEvents) {
        unsubscribeEvents();
        unsubscribeEvents = null;
      }
      piSession.dispose();
      piSession = null;
    }

    const session = await ensureSession();
    promptTurns.assert(promptTurns.capture());
    bindProducer(session);

    // Force the Polo AI-built system prompt onto the Pi session. Direct assignment
    // to `state.systemPrompt` is wiped on every `session.prompt()` call by the Pi
    // SDK (see system-prompt-override.ts).
    if (msg.systemPrompt) {
      applySystemPromptOverride(session, msg.systemPrompt);
    }

    // POO-479 unit 3: the turn runtime is the ONE owner of this turn — the
    // pre-send compaction, the prompt, the per-step judgment, the overflow
    // recovery and the single finalizing agent_end all happen inside it.
    const originalTurn = promptTurns.capture();
    runtime = createTurnRuntime({
      session,
      turnId: msg.canonicalTurnId,
      userMessage: msg.message,
      images: msg.images,
      emitEvent: event => {
        steerAckBeforeTerminalEvent(event);
        send({ type: 'event', canonicalTurnId: msg.canonicalTurnId, event: event as unknown as OutboundAgentEvent });
      },
      // The runtime releases exactly ONE final agent_end (after polo_turn_end).
      // It must reach the main process even when the turn's FIFO context was
      // closed by an abort, so it bypasses handleSessionEvent's
      // promptTurns.assert gate — an agent_end needs no strip/anchor/prefetch
      // handling (those attach to message_* / tool events only).
      forwardEvent: event => {
        steerAckBeforeTerminalEvent(event);
        send({ type: 'event', canonicalTurnId: msg.canonicalTurnId, event: event as unknown as OutboundAgentEvent });
      },
      emitError: (message, code) => send({ type: 'error', canonicalTurnId: msg.canonicalTurnId, message, code }),
      // POO-569 B0: the THRESHOLD reserve (per model under the policy flag) —
      // not the settings manager's SUMMARY reserve.
      reserveTokens: () => activeThresholdReserveTokens(),
      // POO-569 B4: the compaction-loop breaker's entry derivation (restart
      // proof — read fresh from the branch entries at every judgment).
      consecutiveRapidRefills: () => consecutiveRapidRefills(branchEntriesOf(session)),
      // POO-569 B1: the post-compaction reinjection (judgment + idempotence
      // live inside the executor; the runtime calls it at its three points).
      // Sources: the approved plan (B2), recent files + the envelope list
      // (B3); key requirements join with C1.
      ...(TURN_RUNTIME_FLAGS.postCompactionReinject ? {
        reinject: createReinjectExecutor({
          session,
          contextWindowTokens: () => piSession?.agent.state.model?.contextWindow ?? 0,
          collect: () => {
            const entries = branchEntriesOf(session);
            return {
              // POO-569 B2: the approved plan (D6) — validated + read HERE so
              // containment failures skip the section (one diag line each).
              planText: readApprovedPlanForReinject(currentTurnContextPin?.planPath, initConfig?.plansFolderPath),
              // POO-570 C1: the user's key requirements, verbatim, carried
              // across compactions through the injected entry's details.
              // Review P1-7: the RAW text source (the prompt's rawUserText
              // field, keyed by the framed message). Round-3 R1: collection
              // keeps EVERY user message — the live-context liveness moved
              // to the builder as a render-time skip (aliveRequirementTexts),
              // so a later compaction cutting a still-alive message finds it
              // in the injected entry's details instead of losing it forever.
              keyRequirements: keyRequirementsFromEntries(entries, {
                rawTextOf: framed => rawUserTextByFramedMessage.get(framed),
              }),
              // Round-3 R1: the alive texts for the RENDER skip — normalized
              // with the same rawTextOf pipeline as the gatherer.
              aliveRequirementTexts: aliveRequirementTextsOf(session),
              // POO-569 B3: the recent files (D10) — the last compaction
              // entry's cumulative SDK lists, modified before read,
              // budget-capped (missing/binary/oversize → path-only lines).
              // Review P0-2: only paths whose LAST read/write/edit tool call
              // SUCCEEDED become candidates (a user-denied read is never
              // re-read), and every read is gated on realpath containment in
              // the session working directory + a regular-file stat + the
              // 64KB re-read cap BEFORE any content is read.
              recentFileLines: buildRecentFileLines(
                successfulRecentFiles(entries, recentFilesFromEntries(entries)),
                resolvedCwd(),
              ),
              // POO-569 B3: the saved-outputs envelope list (D11), ≤20 rows.
              savedOutputLines: savedOutputLinesFromEntries(entries),
            };
          },
          debug: turnRuntimeDebugLog,
        }),
      } : {}),
      compactionChain,
      // POO-570 C2: the summary focus — App SDK instructions as-is, the
      // desktop default otherwise (see baseCompactionInstructions).
      compactionInstructions: baseCompactionInstructions(),
      // POO-480 unit 7: the raise surface + the truncated-tool gate.
      outputLimitPolicy: mainSessionOutputLimitPolicy ?? undefined,
      toolTruncation: toolTruncationGate,
      // POO-481 unit U3 (plan §4/§5): the plan continuation surface — the
      // hold gate, the terminal-exit judgment, the per-segment budget and the
      // verification wire all read the worker plan store through it.
      plan: planRuntimeDeps(msg.canonicalTurnId),
      // POO-534 (plan §3.6): the pre-delivery check surface — the hold gate's
      // substantial-output threshold, the written-path payload and the
      // `pre_deliver_verify` wire all read the per-turn tracker through it.
      // Inert under TURN_RUNTIME_FLAGS.preDeliverCheck === false.
      preDeliver: preDeliverRuntimeDeps(msg.canonicalTurnId),
      debug: turnRuntimeDebugLog,
    });
    activeTurnRuntime = runtime;
    // POO-502: the turn now owns the worker — id-bearing steers are accepted
    // into the base queue until the finalize sweep closes the gate.
    steerAck.beginTurn();

    // Wire up event handler THROUGH the runtime's gate: mid-turn agent_ends
    // are held (exactly one final agent_end is released after polo_turn_end)
    // and nothing is forwarded after the turn's terminal.
    if (unsubscribeEvents) {
      unsubscribeEvents();
    }
    unsubscribeEvents = session.subscribe(event => {
      // POO-502: a user message_start that consumed a queued steer is the
      // delivery proof — ack it before/independently of the runtime's gate.
      steerAck.observeSdkEvent(event);
      if (!runtime!.observe(event)) return;
      handleSessionEvent(event, originalTurn);
    });

    try {
      await runtime.run();
    } finally {
      // Review N7: the runtime settled (resolve or reject) — its own
      // polo_turn_end went out before any terminal, so the legacy catches
      // must not append a second one.
      runtimeState.settled = true;
    }
  } catch (error) {
    // POO-502: finalize sweep BEFORE the legacy terminal events — a hard
    // failure after the runtime opened the steer gate leaves the gate open
    // (no polo_turn_end ever went through the emit closures), so the catch is
    // this exit's only sweep point. Idempotent when the runtime already
    // finalized through its own terminal.
    steerAck.closeTurn();
    // Failures BEFORE the runtime started (session creation, subscription
    // setup) keep the legacy exit (review I2: now WITH the turn's
    // polo_turn_end): error channel + synthetic agent_end so the main
    // process event queue unblocks. Runtime failures finalize inside the
    // runtime and never reach this catch — and when a settle-tail failure
    // DOES surface after a settled runtime, its polo_turn_end is already on
    // the wire (N7): only the error + agent_end follow.
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`Prompt failed: ${errorMsg}`);
    if (!runtimeState.settled) emitLegacyTurnEnd(msg.canonicalTurnId, 'runtime_setup_failed');
    send({ type: 'error', canonicalTurnId: msg.canonicalTurnId, message: errorMsg, code: 'prompt_error' });
    send({ type: 'event', canonicalTurnId: msg.canonicalTurnId, event: { type: 'agent_end', messages: [] } });
  } finally {
    if (runtime && activeTurnRuntime === runtime) activeTurnRuntime = null;
    runtime?.dispose();
  }
}

function handleRegisterTools(msg: Extract<InboundMessage, { type: 'register_tools' }>): void {
  if (initConfig?.toolExecutionPolicy === 'managed-file-only') {
    debugLog(MANAGED_TOOL_UNSUPPORTED);
    return;
  }
  // Session tools use explicit REPLACE semantics: the main process sends the
  // complete session-tool set on every registration, so tools omitted from
  // the list (e.g. request_user_input after a desktop → messaging turn
  // switch) are removed — the per-turn capability bit fails closed.
  // Pool tools (MCP/API sources) use REPLACE semantics too (POO-639 D1):
  // the main process always sends the COMPLETE pool set, so omission is
  // removal and an EMPTY pool set clears every source tool (disconnect /
  // expiry / user disabled the last source must not leave ghost tools).
  // Do NOT reintroduce merge-by-name here — the only production sender is
  // pi-agent.ts registerPoolToolsWithSubprocess, which always sends full
  // sets (empty set included).
  const scope = msg.scope ?? 'pool';
  if (initConfig?.toolExecutionPolicy === 'app-sandbox' && scope !== 'session') {
    debugLog(`${APP_SANDBOX_TOOL_UNSUPPORTED}: rejecting ${scope} tool registration in app-sandbox`);
    send({
      type: 'error',
      message: `${APP_SANDBOX_TOOL_UNSUPPORTED}: scope "${scope}" tools are forbidden in app-sandbox`,
      code: 'app_sandbox_pool_tools_forbidden',
    });
    return;
  }
  const total = proxyToolRegistry.register(scope, msg.tools);
  debugLog(`Registered ${msg.tools.length} ${scope} proxy tools (effective total: ${total}: ${proxyToolRegistry.tools.map(t => t.name).join(', ')})`);

  // If session exists, mark for recreation on next prompt.
  // Don't dispose mid-generation — the flag is checked in handlePrompt().
  // POO-639 D1: the zero-source send path now re-registers the (unchanged)
  // empty pool set on EVERY message — log only when the effective set
  // actually mutated (registry marks changed internally), otherwise this
  // line claims a recreation that will not happen.
  if (piSession && proxyToolRegistry.toolsChanged) {
    debugLog('Proxy tools changed — session will be recreated on next prompt');
  }
}

function handleToolExecuteResponse(msg: Extract<InboundMessage, { type: 'tool_execute_response' }>): void {
  const pending = pendingToolExecutions.get(msg.requestId);
  if (pending) {
    pendingToolExecutions.delete(msg.requestId);
    // POO-349 U2b: the host atomically reports which session tools this
    // tool_result newly activated (load_tools / direct use of an unloaded
    // session tool). Merge it into the interceptor's request-header registry
    // BEFORE resolving, inside the pending guard — a response arriving after
    // an abort (its entry already cleared) must never touch the registry and
    // pollute the next turn's filtering. No field (or empty array) is a no-op:
    // filtering is never cleared and never opened from the unset state here.
    applyToolResponseActiveSessionTools(msg.activeSessionTools, proxyToolRegistry.sessionToolNames);
    pending.resolve(msg.result);
  } else {
    debugLog(`No pending tool execution for requestId: ${msg.requestId}`);
  }
}

function handlePreToolUseResponse(msg: Extract<InboundMessage, { type: 'pre_tool_use_response' }>): void {
  const pending = pendingPreToolUse.get(msg.requestId);
  if (pending) {
    pendingPreToolUse.delete(msg.requestId);
    pending.resolve({ action: msg.action, input: msg.input, reason: msg.reason });
  } else {
    debugLog(`No pending pre_tool_use for requestId: ${msg.requestId}`);
  }
}

/**
 * Unblock approval and proxy-tool waits, and clear the SDK queues, before an
 * abort settles. Shared by the turn-runtime path and the legacy fallback.
 */
function releasePendingWaitsForAbort(): void {
  for (const [, pending] of pendingPreToolUse) pending.resolve({ action: 'block', reason: 'Aborted' });
  pendingPreToolUse.clear();
  for (const [, pending] of pendingToolExecutions) pending.resolve({ content: 'Tool execution cancelled', isError: true });
  pendingToolExecutions.clear();
  // POO-533 (H8 纵深防御): the abort path terminates ALL in-flight brains —
  // the main process may never send delegate_cancel (it is best-effort);
  // leaving a running brain behind means a billing orphan.
  delegateRunner.terminateAll('turn aborted');
  // POO-481 review (P2): give up the in-flight plan verification waits by
  // CLEARING the table only — never resolve {ok:false} here. This runs BEFORE
  // runtime.requestAbort() fires verifyAbortWake (see handleAbort), so a
  // resolved ok:false would win the race inside awaitPlanVerify and the
  // runtime would read it as the 核验出错 branch (ok:false → treat as passed
  // → completed), swallowing the user's abort. Giving the wait up is the
  // RUNTIME's job: verifyAbortWake settles it as 'abort' and
  // planVerifyAbandoned drops the resolver entry (same table). After the
  // clear, a late plan_verify_response hits the "no pending request" path
  // and is dropped — parking is impossible because the runtime never awaits
  // this promise past finish() (the abort wake / deadline settle it).
  pendingPlanVerifies.clear();
  // POO-534: the pre-delivery wait follows the same discipline — cleared
  // WITHOUT resolving; the runtime's abort wake (verifyAbortWake, shared
  // single slot) settles the wait as 'abort' and drops the entry through
  // preDeliverVerifyAbandoned. A late response hits the "no pending request"
  // drop.
  pendingPreDeliverVerifies.clear();
  prefetchCache.clear();
}

async function handleAbort(canonicalTurnId?: string): Promise<void> {
  // POO-533（审查阻塞 8 / H8 第一处，wire 补测钉住）：abort 无条件终止全部
  // 在途脑子——abortAndDrain 对无主回合上下文的 turnId 会提前返回，兜底
  // 必须放在这个门之外。
  delegateRunner.terminateAll('turn aborted');
  const runtime = activeTurnRuntime;
  if (runtime && (!canonicalTurnId || runtime.turnId === canonicalTurnId)) {
    // POO-479 unit 3: the turn runtime owns the turn's single agent_end —
    // notify it, let it finish (polo_turn_end → final agent_end), and do NOT
    // send one here. The context was closed by abortAndDrain above, so late
    // tool approvals still fail closed.
    await promptTurns.abortAndDrain(canonicalTurnId, async () => {
      releasePendingWaitsForAbort();
      if (piSession) {
        try {
          // The matching original turn was closed above. Remove only its SDK
          // queues before B can enter; abort() alone leaves compaction/timers.
          piSession.abortCompaction();
          piSession.clearQueue();
        } catch (error) { debugLog(`Abort queue cleanup failed: ${error instanceof Error ? error.message : String(error)}`); }
      }
      await runtime.requestAbort();
    });
    return;
  }
  // No active runtime turn matched (abort after completion, or during a
  // manual compaction): legacy path — tear down and emit the synthetic
  // agent_end so the main process event queue unblocks.
  let abortedActive = false;
  await promptTurns.abortAndDrain(canonicalTurnId, async () => {
    abortedActive = true;
    releasePendingWaitsForAbort();
    if (piSession) {
      try {
        piSession.abortCompaction();
        piSession.clearQueue();
        await piSession.abort();
      }
      catch (error) { debugLog(`Abort failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  });
  if (abortedActive && canonicalTurnId) {
    send({ type: 'event', canonicalTurnId, event: { type: 'agent_end', messages: [] } });
  }
}

async function handleMiniCompletion(msg: Extract<InboundMessage, { type: 'mini_completion' }>): Promise<void> {
  // Call queryLlm directly (not runMiniCompletion) so auth errors propagate
  // as 'error' messages instead of being swallowed and returned as null.
  // runMiniCompletion is kept for the summarize callback where null is acceptable.
  try {
    // R2 B5: the escalated tier's model + thinking level ride through — the
    // ephemeral session runs the CONNECTION DEFAULT model at a real thinking
    // level instead of the pinned-off mini shape.
    const result = await queryLlm(
      { prompt: msg.prompt, ...(msg.model !== undefined ? { model: msg.model } : {}) },
      msg.thinkingLevel !== undefined ? { thinkingLevelOverride: msg.thinkingLevel } : undefined,
    );
    send({ type: 'mini_completion_result', id: msg.id, text: result.text || null });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[handleMiniCompletion] Error: ${errorMsg}`);
    send({ type: 'error', message: errorMsg, code: 'mini_completion_error' });
  }
}

// INVARIANT: the full LLMQueryRequest shape must pass through this RPC unchanged.
// Adding a field to LLMQueryRequest? Nothing to do here — we pass `msg.request`
// to queryLlm() verbatim. But verify queryLlm() actually honors the new field;
// request-propagation + request-honoring are independent (see #596).

// POO-134: per-query cancellation registry. `llm_query_cancel {id}` fires the
// registered canceller, which aborts/disposes the ephemeral session running
// that query so the model HTTP request is actually torn down — not just the
// main-process await. Entries are self-cleaning: every queryLlm completion
// (result, error or cancel) removes its own handle.
const llmQueryCancellers = new Map<string, () => void>();

async function handleLlmQuery(msg: Extract<InboundMessage, { type: 'llm_query' }>): Promise<void> {
  try {
    const result = await queryLlm(msg.request, {
      onStarted: (cancel) => { llmQueryCancellers.set(msg.id, cancel); },
      onCancelled: () => { llmQueryCancellers.delete(msg.id); },
      isolation: msg.isolation,
      // POO-533 信封字段（缺省 undefined = 旧行为）。
      thinkingLevel: msg.thinkingLevel,
      strictModel: msg.strictModel,
    });
    send({ type: 'llm_query_result', id: msg.id, result });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[handleLlmQuery] Error: ${errorMsg}`);
    // Dual-emit: the generic `error` channel drives main-process OAuth
    // auth-refresh detection (centralized in PiAgent), while the targeted
    // `llm_query_result` rejects the pending promise for this specific call.
    // A cancellation is surfaced the same way — the caller's local signal
    // already rejected its side, so this only closes the subprocess half.
    const code = errorMsg.includes('queryLlm cancelled') ? 'llm_query_cancelled' : 'llm_query_error';
    send({ type: 'error', message: errorMsg, code });
    send({ type: 'llm_query_result', id: msg.id, result: null, errorMessage: errorMsg, errorCode: code });
  } finally {
    llmQueryCancellers.delete(msg.id);
  }
}

async function handleLlmQueryCancel(msg: Extract<InboundMessage, { type: 'llm_query_cancel' }>): Promise<void> {
  const cancel = llmQueryCancellers.get(msg.id);
  if (!cancel) {
    // Already finished (or never started) — nothing to tear down.
    debugLog(`[handleLlmQueryCancel] No in-flight llm_query for id ${msg.id}`);
    return;
  }
  debugLog(`[handleLlmQueryCancel] Cancelling llm_query ${msg.id}`);
  try {
    cancel();
  } catch (error) {
    debugLog(`[handleLlmQueryCancel] Cancel failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ============================================================
// POO-533 换脑底座 — worker 侧接线
// ============================================================

/**
 * 起一个脑子的临时会话（Pi 通道「有手的脑子」，Plan §3.1.2）：复用
 * ephemeral 会话的创建形态（PiSessionManager.inMemory()、隔离 agentDir），
 * 差别：只给 delegate-run 自建的工具层；思考档位按信封；带档位与批次
 * 私有头的派生模型对象（X-Polo-Model-Tier / X-Polo-Delegate-Batch）。
 *
 * H6：输出上限钩子不带回合桥（默认钩子只写 stderr 日志，与 ephemeral
 * mini-completion 会话同形）；本会话的事件只被 delegate-run 本地 subscribe，
 * 从不进主事件转发器。
 */
async function createBrainSession(
  request: Extract<InboundMessage, { type: 'delegate_run' }>['request'],
  tools: ToolDefinition<any>[],
): Promise<{
  session: AgentSession;
  getModelActual: () => string | undefined;
  captureUsage: () => import('../../shared/src/agent/delegate/contract.ts').DelegateResultMessage['result']['usage'] | undefined;
}> {
  if (!initConfig) throw new Error('Cannot create brain session: init not received');
  const { authStorage, modelRegistry } = createAuthenticatedRegistry();

  // 严格型号（strictModel 同一纪律）：解析不到直接失败，不回退。
  const piModel = resolveRuntimePiModel(modelRegistry, request.modelId, initConfig.piAuth?.provider, shouldPreferCustomEndpoint());
  if (!piModel) {
    throw new Error(`Could not resolve delegate model "${request.modelId}" for provider "${initConfig.piAuth?.provider ?? '(unknown)'}"`);
  }
  // 派生模型对象：档位与批次私有头（M1 的读取端在网关；本地凭据代理对
  // 未知的 X-Polo-* 头透传与否由 invocation-credential-proxy 决定）。
  const derivedModel = {
    ...piModel,
    headers: {
      ...(piModel.headers ?? {}),
      'X-Polo-Model-Tier': request.tier,
      ...(request.batchId ? { 'X-Polo-Delegate-Batch': request.batchId } : {}),
    },
  } as typeof piModel;

  const brainAgentDir = initConfig.sessionPath ? join(initConfig.sessionPath, '.pi-agent-delegate') : undefined;
  if (brainAgentDir) mkdirSync(brainAgentDir, { recursive: true });

  const brainOptions: CreateAgentSessionOptions = {
    cwd: resolvedCwd(),
    authStorage,
    modelRegistry,
    customTools: tools,
    tools: tools.map(t => t.name),
    sessionManager: PiSessionManager.inMemory(),
    model: derivedModel,
    // 思考档位：换脑按策略解析（BD-07），不是 HELPER_THINKING_LEVEL。
    // 主进程在 request.systemPrompt 之外未传档位——按本会话的 Polo 解析值
    // 走（与主会话同档）。
    thinkingLevel: THINKING_TO_PI[initConfig.thinkingLevel as keyof typeof THINKING_TO_PI] ?? THINKING_TO_PI[HELPER_THINKING_LEVEL],
    ...(brainAgentDir ? { agentDir: brainAgentDir } : {}),
  };
  brainOptions.settingsManager = createPoloRetrySettingsManager(resolvedCwd(), brainAgentDir);
  const { session } = await createAgentSession(brainOptions);
  // H6：只装输出上限（不带回合桥），与 ephemeral mini-completion 同形。
  installPoloOutputLimit(session);
  try {
    await session.setModel(derivedModel);
  } catch (error) {
    debugLog(`[delegate] setModel failed on brain session: ${error instanceof Error ? error.message : String(error)}`);
  }
  // 中项（审查 16）：outputSchema 接上——拼进系统提示（与 buildCallLlmRequest
  // 同样的「schema 指令进提示」做法，Pi 的 ephemeral 会话没有原生
  // structured-output 通道）。
  const brainSystemPrompt = request.outputSchema
    ? `${request.systemPrompt || 'Reply with the requested structured result.'}\n\nYour final reply MUST be a single JSON object that validates against this JSON Schema:\n${JSON.stringify(request.outputSchema)}`
    : (request.systemPrompt || '');
  if (brainSystemPrompt) {
    applySystemPromptOverride(session, brainSystemPrompt);
  }

  let lastUsage: import('../../shared/src/agent/delegate/contract.ts').DelegateResultMessage['result']['usage'] | undefined;
  let modelActual: string | undefined;
  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === 'message_end') {
      const m = event.message as { role?: string; usage?: Record<string, unknown>; provider?: string; model?: string } | undefined;
      if (m?.role !== 'assistant' || !m.usage) return;
      const u = m.usage as Record<string, unknown>;
      const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
      const input = num(u.input), output = num(u.output), cacheRead = num(u.cacheRead), cacheWrite = num(u.cacheWrite);
      lastUsage = {
        ...(input !== undefined ? { inputTokens: input } : {}),
        ...(output !== undefined ? { outputTokens: output } : {}),
        ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
        ...((input !== undefined || output !== undefined || cacheRead !== undefined || cacheWrite !== undefined)
          ? { totalTokens: (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) }
          : {}),
      };
      // BD-17：实际服务的型号（上游响应的 reportedModel；与请求的可能不同）。
      modelActual = typeof m.model === 'string' ? m.model : undefined;
    }
  });

  return {
    session,
    getModelActual: () => modelActual,
    captureUsage: () => lastUsage,
  };
}

/** 脑子的数据源工具规格：从主会话的 proxy 注册表取同源描述与 schema。 */
function delegateProxySpecs(): import('./delegate-run.ts').DelegateProxyToolSpec[] {
  const specs: import('./delegate-run.ts').DelegateProxyToolSpec[] = [];
  for (const logicalName of [...DELEGATE_PROJECT_CONTEXT_TOOLS, ...DELEGATE_CONNECTOR_TOOLS]) {
    const def = proxyToolRegistry.tools.find(t => t.name === `mcp__session__${logicalName}`);
    if (!def) continue; // 本会话不可见的工具对脑子也不存在（fail-closed）
    specs.push({ logicalName, description: def.description, inputSchema: def.inputSchema });
  }
  return specs;
}

const delegateRunner = new DelegateRunner({
  send: (message) => send(message),
  debug: debugLog,
  cwd: () => resolvedCwd(),
  get proxySpecs() {
    return delegateProxySpecs();
  },
  // 阻塞 2（后半）：内建读工具按主会话的 toolExecutionPolicy 收敛——
  // app-sandbox 且 enableFileSandboxTools === false 时脑子拿不到
  // read/grep/find/ls（与主会话 :876-880 的形态对齐）。POO-553 第二裁定：
  // 同一门收敛 write 档的 edit/write（文件工具族同门）。
  includeBuiltinReadTools: () =>
    !(initConfig?.toolExecutionPolicy === 'app-sandbox' && initConfig?.enableFileSandboxTools === false),
  // POO-553 第二裁定：bash 的策略门——app-sandbox 姿态下主会话本就没有
  // bash（内建装配在该策略从不注册 bash），脑子同样不给（fail closed
  // 降级：bash 档退化为 write 工具面；系统提示词按实际授予面改写——
  // delegate-run 的 amendBrainSystemPromptForGrantedSurface）；managed-
  // file-only 的 delegate_run 已被整条拒绝，不在此列。
  includeBuiltinBashTools: () => initConfig?.toolExecutionPolicy !== 'app-sandbox',
  // POO-553 审查修复（P1-3）：脑内 bash 的凭据清洗开关与主会话
  // wrapSingleTool 同源（credentialIsolation）。
  sanitizeBrainBash: () => initConfig?.credentialIsolation === true,
  // POO-553 审查修复（P2-8）：写档脑子的产出接回合观测——路径与内容字节
  // 进本回合的 turnTracking（与主会话自己的 edit/write 同一口径），使
  // 「全部由写档脑子产出的交付物」也能触发出场② 够分量门槛、文件路径进
  // 核对材料。
  onBrainWriteObservation: (toolName, args) => {
    noteSuccessfulWrite(turnTracking, toolName, args);
  },
  createBrainSession,
});

function handleDelegateRun(msg: Extract<InboundMessage, { type: 'delegate_run' }>): void {
  if (initConfig?.toolExecutionPolicy === 'managed-file-only') {
    // 中项（审查 18）：managed-file-only（Polo CLI）不换脑——但静默丢弃会
    // 让主进程挂死在等结果；回一条失败结果让派发立即落终态。
    debugLog(`${MANAGED_TOOL_UNSUPPORTED}: delegate_run rejected`);
    send({
      type: 'delegate_result',
      id: msg.id,
      result: {
        status: 'failed',
        text: '',
        failure: { code: 'policy_blocked', message: MANAGED_TOOL_UNSUPPORTED },
      },
    });
    return;
  }
  delegateRunner.handleDelegateRun(msg);
}

function handleDelegateCancel(msg: Extract<InboundMessage, { type: 'delegate_cancel' }>): void {
  delegateRunner.handleDelegateCancel(msg);
}

function handleDelegateToolResponse(msg: Extract<InboundMessage, { type: 'delegate_tool_response' }>): void {
  delegateRunner.handleDelegateToolResponse(msg);
}

async function handleEnsureSessionReady(msg: Extract<InboundMessage, { type: 'ensure_session_ready' }>): Promise<void> {
  const session = await ensureSession();
  send({
    type: 'ensure_session_ready_result',
    id: msg.id,
    sessionId: session.sessionId || null,
  });
}

async function handleCompact(msg: Extract<InboundMessage, { type: 'compact' }>): Promise<void> {
  try {
    const session = await ensureSession();
    // POO-479 unit 3: manual /compact runs on the SAME serialized chain as the
    // turn runtime's pre-send and overflow-recovery compactions — the
    // replacement for the deleted waitForCompaction polling. Public
    // session.compact() calls agent.abort() and uses its own controller; if
    // it ran concurrently with another compaction, agent state churns and the
    // SDK's race surface widens (polo-ai-oss#464). Chained operations now
    // QUEUE instead of racing, and each carries its own
    // compactionDeadlineMs deadline instead of an unbounded wait.
    // POO-435 (review R3): the compaction summary stays pinned to thinking OFF
    // by the session-lifetime event watcher (handleCompactionThinkingPin) —
    // compact() emits compaction_start/compaction_end around the summary
    // request. No pinning logic needed at this call site.
    const result = await compactionChain.run(() => runCompactionWithDeadline(session, {
      // POO-570 C2: the /compact one-shot sentence MERGES with the base
      // focus (App SDK as-is / desktop default) — 合并不互相覆盖.
      customInstructions: mergeSummaryInstructions(msg.customInstructions, baseCompactionInstructions()),
      deadlineMs: resolveTurnRuntimeParams().compactionDeadlineMs,
    }));
    // POO-569 B4 review P1-5: a COMPLETED manual /compact RESETS the loop
    // breaker's streak — the trip copy promises manual compaction as the way
    // out, so the reset makes that exit real (each manual compaction buys a
    // fresh bounded budget of three auto compactions). The SDK compaction
    // entry landed inside compact(); this event rides after it and the
    // derivation treats everything up to it as forgiven. Best-effort.
    appendCompactionEvent(session, { kind: 'manual' });
    send({
      type: 'compact_result',
      id: msg.id,
      success: true,
      result: {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: result.tokensBefore,
      },
    });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[compact] Failed: ${errorMsg}`);
    send({
      type: 'compact_result',
      id: msg.id,
      success: false,
      errorMessage: errorMsg,
    });
  }
}

async function handleSetAutoCompaction(msg: Extract<InboundMessage, { type: 'set_auto_compaction' }>): Promise<void> {
  // POO-479 unit 2: the engine's auto-compaction is pinned OFF on the
  // session's settings manager (retry-policy.ts) and Polo's turn runtime owns
  // "when to compact". This handler used to call
  // session.setAutoCompactionEnabled(enabled) — which WROTE the user's global
  // settings file on every spawn (setCompactionEnabled marks + saves). It now
  // never touches the SDK or disk and always reports enabled:false; the
  // protocol shape stays so an older main process keeps talking to a newer
  // worker.
  debugLog(`[set_auto_compaction] Engine autonomy is pinned OFF — ignoring requested enabled=${msg.enabled}`);
  send({
    type: 'set_auto_compaction_result',
    id: msg.id,
    success: true,
    enabled: false,
  });
}

async function handleUpdateRuntimeConfig(msg: RuntimeConfigUpdateMessage): Promise<void> {
  try {
    if (!initConfig) {
      throw new Error('Runtime config update received before init');
    }

    initConfig = {
      ...initConfig,
      model: msg.model,
      providerType: msg.providerType ?? initConfig.providerType,
      authType: msg.authType ?? initConfig.authType,
      baseUrl: msg.baseUrl,
      customEndpoint: msg.customEndpoint,
      customModels: msg.customModels,
    };

    if (piModelRegistry && initConfig.baseUrl?.trim() && initConfig.customEndpoint) {
      const modelEntries: CustomEndpointModelEntry[] = (initConfig.customModels?.length
        ? initConfig.customModels
        : [initConfig.model || 'default']
      ).map(normalizeCustomEndpointModelEntry);

      customEndpointModelIds = new Set();
      customModelOverrides.clear();
      registerCustomEndpointModels(
        piModelRegistry,
        initConfig.customEndpoint.api,
        initConfig.credentialProxy?.baseUrl ?? initConfig.baseUrl.trim(),
        modelEntries,
      );
    }

    if (piSession && piModelRegistry) {
      let piModel = resolveRuntimePiModel(piModelRegistry, msg.model, initConfig.piAuth?.provider, shouldPreferCustomEndpoint());
      if (!piModel && initConfig.baseUrl?.trim() && initConfig.customEndpoint) {
        const bareId = stripPiPrefix(msg.model);
        registerCustomEndpointModels(
          piModelRegistry,
          initConfig.customEndpoint.api,
          initConfig.credentialProxy?.baseUrl ?? initConfig.baseUrl.trim(),
          [{ id: bareId }],
        );
        piModel = piModelRegistry.find('custom-endpoint', bareId) ?? undefined;
        debugLog(`[runtime_config] Dynamically registered custom endpoint model: ${bareId}`);
      }

      if (!piModel) {
        throw new Error(`Could not resolve model after runtime update: ${msg.model}`);
      }

      await piSession.setModel(piModel);
      replayPoloThinkingLevelAfterModelSwitch(piSession, 'runtime_config');
      setInterceptorApiHints(piModel as { api?: string; provider?: string; baseUrl?: string });
      debugLog(`[runtime_config] Updated runtime config and active model: ${piModel.provider}/${piModel.id}`);
    } else {
      debugLog('[runtime_config] Stored update; no active session/model registry yet');
    }

    send({ type: 'update_runtime_config_result', id: msg.id, success: true, updated: true });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[runtime_config] Failed: ${errorMsg}`);
    send({ type: 'update_runtime_config_result', id: msg.id, success: false, updated: false, errorMessage: errorMsg });
  }
}

async function handleSetModel(msg: Extract<InboundMessage, { type: 'set_model' }>): Promise<void> {
  debugLog(`[set_model] Received: ${msg.model}`);
  // POO-349 review item 4: persist the model switch into initConfig BEFORE
  // the no-session early return — handleUpdateRuntimeConfig already keeps
  // initConfig.model in sync, and ensureSession()'s (re)build path resolves
  // the session model FROM initConfig.model, so a set_model followed by a
  // register_tools-triggered session rebuild must use the NEW model instead
  // of silently falling back to the stale one. The interceptor model hints
  // (POLO_AI_PI_MODEL_API et al.) stay in sync via setInterceptorApiHints in
  // the resolved / failed branches below and in ensureSession.
  if (initConfig && msg.model) {
    initConfig.model = msg.model;
  }
  if (!piSession || !piModelRegistry) {
    debugLog(`[set_model] No active session or model registry, ignoring`);
    return;
  }
  let piModel = resolveRuntimePiModel(piModelRegistry, msg.model, initConfig?.piAuth?.provider, shouldPreferCustomEndpoint());

  // For custom endpoints, dynamically register unknown models so mid-session switching works.
  // Uses registerCustomEndpointModels which accumulates into the existing model set
  // (registerProvider replaces, so we track all IDs and re-register the full set).
  if (!piModel && initConfig?.baseUrl?.trim() && initConfig?.customEndpoint) {
    const bareId = stripPiPrefix(msg.model);
    registerCustomEndpointModels(
      piModelRegistry,
      initConfig.customEndpoint.api,
      initConfig.credentialProxy?.baseUrl ?? initConfig.baseUrl!.trim(),
      [{ id: bareId }],
    );
    piModel = piModelRegistry.find('custom-endpoint', bareId) ?? undefined;
    debugLog(`[set_model] Dynamically registered custom endpoint model: ${bareId}`);
  }

  if (!piModel) {
    debugLog(`[set_model] Could not resolve model: ${msg.model}`);
    setInterceptorApiHints(undefined);
    return;
  }
  try {
    await piSession.setModel(piModel);
    replayPoloThinkingLevelAfterModelSwitch(piSession, 'set_model');
    setInterceptorApiHints(piModel as { api?: string; provider?: string; baseUrl?: string });
    debugLog(`[set_model] Model changed to: ${msg.model} (resolved: ${piModel.provider}/${piModel.id})`);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[set_model] Failed to set model: ${errorMsg}`);
  }
}

/**
 * POO-435 (review R3): pin the COMPACTION SUMMARY to thinking off, like every
 * other helper call (orchestrator ruling 2026-12-20; "should compaction
 * think" stays a separate product decision).
 *
 * Mechanism — the session's PUBLIC event stream only. pi 0.73.1 has exactly
 * two compaction paths and BOTH emit `compaction_start` synchronously through
 * `AgentSession._emit` (which iterates listeners synchronously) BEFORE reading
 * the level, and BOTH emit `compaction_end` on success, abort and failure:
 * - manual: AgentSession.compact() → internal compact(..., this.thinkingLevel)
 *   (dist/core/agent-session.js:1251 / :1297),
 * - auto: the private _runAutoCompaction → the same internal compact(...)
 *   (dist/core/agent-session.js:1452 / :1510).
 * Saving the current level on `compaction_start` and writing 'off' into the
 * public `agent.state.thinkingLevel` (public per pi-agent-core agent.d.ts
 * `get state()`) therefore covers BOTH paths without touching private
 * internals or wrapping methods pi may reimplement. The wire test
 * (__tests__/thinking-level-compaction.wire.test.ts) proves auto compaction
 * really flows through this pin.
 */
function handleCompactionThinkingPin(event: AgentSessionEvent, session: AgentSession): void {
  if (event.type === 'compaction_start') {
    if (compactionPinnedLevel !== null) return; // already pinned; compactions never nest (worker serializes them)
    compactionPinnedLevel = session.thinkingLevel;
    session.agent.state.thinkingLevel = THINKING_TO_PI[HELPER_THINKING_LEVEL];
    debugLog(`[compaction_pin] compaction start (${event.reason}): pinned thinking off, saved session level ${compactionPinnedLevel}`);
  } else if (event.type === 'compaction_end') {
    if (compactionPinnedLevel === null) return;
    session.agent.state.thinkingLevel = compactionPinnedLevel;
    debugLog(`[compaction_pin] compaction end (${event.reason}): restored session level ${compactionPinnedLevel}`);
    compactionPinnedLevel = null;
  }
}

/**
 * POO-435 (review R2): pi's `AgentSession.setModel` re-derives the thinking
 * level from the model being REPLACED — when that model's family does not
 * support thinking, pi falls back to its own settings default (`medium`), so
 * the next request on a deepseek-family model goes out at `medium` while the
 * Polo side still believes the session level (e.g. max). Replay the last
 * Polo-resolved level through the public `setThinkingLevel`; pi clamps it
 * against the NEW model's definition with the same per-family logic used at
 * session creation. No-op when Polo never sent a level (defensive).
 */
function replayPoloThinkingLevelAfterModelSwitch(session: AgentSession, origin: string): void {
  if (lastPoloThinkingLevel === undefined) return;
  try {
    session.setThinkingLevel(lastPoloThinkingLevel);
    debugLog(`[${origin}] Replayed Polo thinking level ${lastPoloThinkingLevel} after model switch`);
  } catch (error) {
    debugLog(`[${origin}] Failed to replay thinking level: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function handleSetThinkingLevel(msg: Extract<InboundMessage, { type: 'set_thinking_level' }>): Promise<void> {
  debugLog(`[set_thinking_level] Received: ${msg.level}`);

  // POO-435 review (F5, pre-existing gap): record the Polo level in initConfig
  // BEFORE the no-session early return, mirroring handleSetModel (POO-349
  // review item 4). ensureSession() builds every (re)created session from
  // initConfig.thinkingLevel, so without this a set_thinking_level sent
  // before the first session is lost, and a register_tools-triggered session
  // rebuild silently reverts the wire to the stale init level. An unknown
  // level is not recorded (same mapping guard as below).
  if (initConfig && THINKING_TO_PI[msg.level as keyof typeof THINKING_TO_PI]) {
    initConfig.thinkingLevel = msg.level;
  }

  if (!piSession) {
    debugLog('[set_thinking_level] No active session, ignoring');
    return;
  }

  const piLevel = THINKING_TO_PI[msg.level as keyof typeof THINKING_TO_PI];
  if (!piLevel) {
    debugLog(`[set_thinking_level] No Pi mapping for level: ${msg.level}`);
    return;
  }

  try {
    piSession.setThinkingLevel(piLevel);
    // POO-435 (review R2): keep the worker-side record of the Polo level in
    // sync so a later setModel can replay it (see lastPoloThinkingLevel).
    lastPoloThinkingLevel = piLevel;
    // POO-435 (review R3): if a compaction is in flight (level pinned off),
    // update the SAVED level too so the restore on compaction_end keeps the
    // caller's new level instead of resurrecting the pre-compaction one.
    if (compactionPinnedLevel !== null) {
      compactionPinnedLevel = piLevel;
    }
    debugLog(`[set_thinking_level] Thinking level changed to: ${msg.level} (mapped: ${piLevel})`);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[set_thinking_level] Failed to set thinking level: ${errorMsg}`);
  }
}

function handleShutdown(): void {
  promptTurns.abort();
  debugLog('Shutdown requested');
  // POO-533 (H8): shutdown terminates every in-flight brain — no billing
  // orphans outlive the worker process.
  delegateRunner.terminateAll('worker shutdown');

  // Unsubscribe events
  if (unsubscribeEvents) {
    unsubscribeEvents();
    unsubscribeEvents = null;
  }

  // Dispose session
  if (piSession) {
    piSession.dispose();
    piSession = null;
  }

  // Reject pending promises
  for (const [, pending] of pendingPreToolUse) {
    pending.resolve({ action: 'block', reason: 'Server shutting down' });
  }
  pendingPreToolUse.clear();

  for (const [, pending] of pendingToolExecutions) {
    pending.resolve({ content: 'Server shutting down', isError: true });
  }
  pendingToolExecutions.clear();

  // POO-481 review (P2): same cleanup on shutdown — CLEAR only, symmetric
  // with releasePendingWaitsForAbort, and for the same reason: a resolved
  // ok:false reads as 核验出错→按通过 on the runtime side. Nothing can park
  // on the dropped waits — process.exit(0) follows immediately.
  pendingPlanVerifies.clear();

  process.exit(0);
}

// ============================================================
// Main JSONL Reader Loop
// ============================================================

async function processMessage(msg: InboundMessage): Promise<void> {
  switch (msg.type) {
    case 'init':
      await handleInit(msg);
      break;

    case 'prompt':
      await handlePrompt(msg);
      break;

    case 'register_tools':
      handleRegisterTools(msg);
      break;

    case 'tool_execute_response':
      handleToolExecuteResponse(msg);
      break;

    case 'pre_tool_use_response':
      handlePreToolUseResponse(msg);
      break;

    case 'abort':
      await handleAbort(msg.canonicalTurnId);
      break;

    case 'mini_completion':
      await handleMiniCompletion(msg);
      break;

    case 'llm_query':
      await handleLlmQuery(msg);
      break;

    case 'llm_query_cancel':
      await handleLlmQueryCancel(msg);
      break;

    case 'ensure_session_ready':
      await handleEnsureSessionReady(msg);
      break;

    case 'set_model':
      await handleSetModel(msg);
      break;

    case 'set_thinking_level':
      await handleSetThinkingLevel(msg);
      break;

    case 'compact':
      await handleCompact(msg);
      break;

    case 'set_auto_compaction':
      await handleSetAutoCompaction(msg);
      break;

    case 'update_runtime_config':
      await handleUpdateRuntimeConfig(msg);
      break;

    case 'steer':
      // POO-502: routed through the ack controller — a fault here stays local
      // (it must never reach this catch's fallback, which would emit an error
      // onto the running turn). Legacy id-less steers keep today's behaviour.
      await steerAck.handleSteer(msg.message, msg.id);
      break;

    case 'token_update':
      if (moduleAuthStorage) {
        const { provider, credential } = msg.piAuth;
        // See ambient comment at the initial `authStorage.set` call — same shape reason.
        moduleAuthStorage.set(provider, credential as unknown as AuthCredential);
        if (initConfig) {
          initConfig.piAuth = msg.piAuth;
        }
        debugLog(`Updated ${credential.type} credential for provider: ${provider}`);
      } else {
        debugLog('token_update received but no authStorage initialized');
      }
      break;

    case 'plan_verify_response': {
      // POO-481 (plan §4): the main process' answer to a `polo_plan_verify`
      // request. U2 never emits the request (the verify step belongs to the
      // continuation loop, unit U3) — a response without a pending request is
      // logged and dropped so the message type is consumed cleanly.
      const resolver = pendingPlanVerifies.get(msg.requestId);
      if (resolver) {
        pendingPlanVerifies.delete(msg.requestId);
        resolver({ ok: msg.ok, ...(msg.verdict !== undefined ? { verdict: msg.verdict } : {}), ...(msg.error !== undefined ? { error: msg.error } : {}) });
        debugLog(`plan_verify_response ${msg.requestId} resolved (ok=${msg.ok})`);
      } else {
        debugLog(`plan_verify_response ${msg.requestId} has no pending request — dropped`);
      }
      break;
    }

    case 'pre_deliver_verify_response': {
      // POO-534 (plan §3.6): the main process' answer to a
      // `polo_pre_deliver_verify` request. Same discipline as the plan table:
      // a response without a pending request is logged and dropped.
      const preDeliverResolver = pendingPreDeliverVerifies.get(msg.requestId);
      if (preDeliverResolver) {
        pendingPreDeliverVerifies.delete(msg.requestId);
        preDeliverResolver({ ok: msg.ok, ...(msg.verdict !== undefined ? { verdict: msg.verdict } : {}), ...(msg.error !== undefined ? { error: msg.error } : {}) });
        debugLog(`pre_deliver_verify_response ${msg.requestId} resolved (ok=${msg.ok})`);
      } else {
        debugLog(`pre_deliver_verify_response ${msg.requestId} has no pending request — dropped`);
      }
      break;
    }

    // POO-533 换脑底座：三条入站消息。
    case 'delegate_run':
      handleDelegateRun(msg);
      break;

    case 'delegate_cancel':
      handleDelegateCancel(msg);
      break;

    case 'delegate_tool_response':
      handleDelegateToolResponse(msg);
      break;

    case 'shutdown':
      handleShutdown();
      break;

    default:
      debugLog(`Unknown message type: ${(msg as any).type}`);
  }
}

function main(): void {
  debugLog('Pi agent server starting');

  const rl = createInterface({ input: process.stdin });

  rl.on('line', (line: string) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line) as InboundMessage;
      processMessage(msg).catch((error) => {
        const errorMsg = error instanceof Error ? error.message : String(error);
        debugLog(`Error processing message: ${errorMsg}`);
        send({ type: 'error', message: errorMsg });
      });
    } catch (parseError) {
      debugLog(`Failed to parse JSONL: ${parseError}`);
    }
  });

  rl.on('close', () => {
    debugLog('stdin closed, shutting down');
    handleShutdown();
  });

  // Handle unexpected errors — process state is unreliable after these,
  // so we attempt to report and then exit immediately.
  // send() is wrapped in try/catch because stdout itself may be broken
  // (e.g. EFAULT from a closed pipe), and we must not let the error
  // report trigger another uncaughtException (which would loop).
  process.on('uncaughtException', (error) => {
    debugLog(`Uncaught exception: ${error.message}`);
    try {
      send({ type: 'error', message: `Uncaught exception: ${error.message}`, code: 'uncaught' });
    } catch {
      // stdout may be broken — swallow to avoid re-triggering
    }
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    debugLog(`Unhandled rejection: ${msg}`);
    try {
      send({ type: 'error', message: `Unhandled rejection: ${msg}`, code: 'unhandled_rejection' });
    } catch {
      // stdout may be broken — swallow to avoid re-triggering
    }
    process.exit(1);
  });
}

main();
