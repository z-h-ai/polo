/**
 * Session-Scoped Tool Callback Registry
 *
 * Extracted from session-scoped-tools.ts to break the dependency between
 * the callback registry (shared by Claude + Pi paths) and the Claude SDK
 * adapter layer (only used by ClaudeAgent).
 *
 * The registry is a simple Map keyed by sessionId. Each backend registers
 * callbacks when a session starts and merges additional callbacks (e.g.
 * browser pane functions) as they become available.
 */

import type { LLMQueryRequest, LLMQueryResult } from './llm-tool.ts';
import type { SpawnSessionFn } from './spawn-session-tool.ts';
import type { BrowserPaneFns } from './browser-tools.ts';
import type { BrowserFastDeciderFn } from './browser-fast-decider.ts';
import type { AuthRequest, GoalUpdateReport, RequestUserInputQuestionArgs } from '@polo-ai/session-tools-core'
import type { ExecuteHostToolFn, SaveSessionFileFn } from './assistant-host-tools.ts';
import { createHash } from 'node:crypto';
import { debug } from '../utils/debug.ts';

/**
 * R54: the ONE irreversible owner-token fingerprint for every diagnostic
 * surface (debug lines, warnings, mismatch errors). Owner tokens are
 * AUTHORIZATION CAPABILITIES — they must never appear verbatim in stderr,
 * Electron main logs or error messages. All register/merge/mismatch/quarantine
 * diagnostics route through this helper.
 */
export function fingerprintOwnerToken(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 8);
}

/**
 * Callbacks that can be registered per-session
 */
export interface SessionScopedToolCallbacks {
  /**
   * Called when a plan is submitted via SubmitPlan tool.
   * Receives the path to the plan markdown file.
   * POO-565 U5: may return the submission outcome (sync or async) —
   * `{kind:'unattended'}` means nobody can review plans on this session and
   * the tool handler answers with the unattended notice (turn continues).
   */
  onPlanSubmitted?: (planPath: string) => import('@polo-ai/session-tools-core').PlanSubmitToolOutcome | void | Promise<import('@polo-ai/session-tools-core').PlanSubmitToolOutcome | void>;

  /**
   * POO-565 U8 (Q22): the plan-mode confirmation callback — the POO-566
   * request-plan-mode tool awaits the host's resolution (user action or the
   * 60s window). Wired by SessionManager guard-wrapped like onPlanSubmitted.
   */
  onPlanModeRequested?: (request: import('@polo-ai/session-tools-core').PlanModeRequestPayload) => Promise<import('@polo-ai/session-tools-core').PlanModeRequestOutcome>;

  /**
   * Called when authentication is requested via OAuth/credential tools.
   * The auth UI should be shown and execution paused.
   */
  onAuthRequest?: (request: AuthRequest) => void;

  /**
   * Called when the agent requests structured user input via
   * request_user_input. The question UI should be shown and the turn paused.
   * May return a Promise — the tool handler awaits the durable handoff.
   * `generationAtRequest` is the issuing turn's processing generation,
   * snapshotted by the agent at tool-call time and carried through.
   */
  onQuestionRequested?: (questions: RequestUserInputQuestionArgs[], generationAtRequest: number) => void | Promise<void>;

  /**
   * POO-331 S3: app-decision asking channel (chat-side write tools —
   * install_project_skill conflict). The payload is DATA-ONLY (opaque
   * transferId, kind, manifest summary, allowed options); the host stamps the
   * persisted QuestionRequest identity and lands the durable handoff.
   * `generationAtRequest` follows the onQuestionRequested discipline.
   */
  onAppDecisionRequested?: (
    decision: import('@polo-ai/session-tools-core').AppDecisionRequest,
    generationAtRequest: number,
  ) => void | Promise<void>;

  /**
   * POO-134: called when the agent files a structured goal_update report on a
   * Goal turn. The report is NOT authority — the host's GoalController applies
   * it only after matching a successful goal_update tool_result of the SAME
   * turn against the GoalID/runGeneration captured at turn start.
   * `generationAtRequest` is the issuing turn's generation, snapshotted at
   * tool-call time and carried through immutably.
   */
  onGoalUpdateReport?: (report: GoalUpdateReport, generationAtRequest: number) => void | Promise<void>;

  /**
   * Reader for the CURRENT processing generation, registered by each agent
   * backend. It is invoked by the tool handler AT TOOL-CALL INITIATION —
   * synchronously, before any await — and the returned value is bound
   * immutably into the callback chain from there.
   */
  getTurnGeneration?: () => number;

  /**
   * POO-196: per-call re-authorized project context facade, registered by the
   * agent backend from its host-injected factory. Read by the
   * project_context_* handlers AT TOOL-CALL TIME (not cached at registration)
   * so a session that leaves the project fence mid-turn stops resolving
   * immediately. Absent/null = the handlers fail closed.
   */
  getProjectContext?: () => import('@polo-ai/session-tools-core').ProjectContextFacade | null;

  /**
   * POO-450 (U6): per-call re-authorized file-edit facade, registered by the
   * agent backend from its host-injected factory. Read by the edit_file_at /
   * open_file_in_sidebar handlers AT TOOL-CALL TIME (never cached at
   * registration). Absent/null = the handlers fail closed.
   */
  getFileEditAt?: () => import('@polo-ai/session-tools-core').FileEditAtFacade | null;

  /**
   * POO-486 U2: per-call re-authorized connector facade, registered by the
   * agent backend from its host-injected factory. Read by the connector_*
   * handlers AT TOOL-CALL TIME (never cached at registration) so a
   * mid-session disconnect stops resolving immediately. Absent/null = the
   * handlers fail closed.
   */
  getConnectorTools?: () => import('@polo-ai/session-tools-core').ConnectorToolsFacade | null;

  /**
   * POO-667 C0 (wired by POO-673 C1 / C7-D1): per-call re-authorized
   * capability facade, registered/merged by the agent backend from its
   * host-injected factory (construction registration + per-turn merge, same
   * seams as getConnectorTools). Read by the 13 capability tool handlers AT
   * TOOL-CALL TIME (never cached) so a mid-turn demotion (pair revoked,
   * space switched, plan mode armed) stops resolving immediately.
   * Absent/null = the handlers fail closed with plain words.
   */
  getCapabilityTools?: () => import('@polo-ai/session-tools-core').CapabilityToolsFacade | null;

  /**
   * POO-498 (PA-CHAT): per-call project automations facade, registered by the
   * host (SessionManager). Read by the automations_* handlers AT TOOL-CALL
   * TIME. Null/absent = not a managed project conversation — fail closed.
   */
  getProjectAutomationsFn?: () => import('@polo-ai/session-tools-core').ProjectAutomationsFacade | null;
  /**
   * POO-260 U-C6 (D11): whether the personal-memory channel is effective for
   * THIS session (logged in x operations on x user switch not off x space
   * fence) — the session layer stamps it per registration like
   * getProjectAutomationsFn. Read per turn for the system-prompt guide
   * section swap; the not-signed-in window keeps the legacy guide.
   */
  memoryChannelActive?: () => boolean;

  /**
   * Agent-native LLM query callback for call_llm tool (OAuth path).
   * Each agent backend sets this to its own queryLlm implementation.
   */
  queryFn?: (request: LLMQueryRequest) => Promise<LLMQueryResult>;

  /**
   * Callback for spawn_session tool — creates an independent session and sends initial prompt.
   * Each agent backend delegates to its onSpawnSession callback.
   */
  spawnSessionFn?: SpawnSessionFn;

  /**
   * POO-535: callback for the delegate tool (one-shot sub-brain). Each agent
   * backend routes this into the session-stamped runDelegate (the
   * main-process coordinator). Fail-closed: absent = the tool answers with
   * plain words instead of reaching any execution path.
   */
  delegateFn?: (input: Record<string, unknown>) => Promise<import('./delegate/contract.ts').DelegateToolResult>;

  /**
   * Browser pane functions for browser_* tools.
   * Set by the Electron session manager — wraps BrowserPaneManager
   * with the session's bound browser instance.
   */
  browserPaneFns?: BrowserPaneFns;

  /**
   * Browser fast decider for `browser_tool suggest` (POO-113 fast layer).
   * Set by the session manager; resolves endpoints from the managed config
   * + LLM connection credentials. Optional — suggest degrades gracefully.
   */
  browserFastDecider?: BrowserFastDeciderFn;

  /** Set labels on a session (defaults to current). */
  setSessionLabelsFn?: (sessionId: string | undefined, labels: string[]) => void | Promise<void>;
  /** Set status on a session (defaults to current). */
  setSessionStatusFn?: (sessionId: string | undefined, status: string) => void | Promise<void>;
  /** Get detailed info about a session (defaults to current). */
  getSessionInfoFn?: (sessionId?: string) => import('@polo-ai/session-tools-core').SessionInfo | null;
  /** List sessions in the workspace with pagination. */
  listSessionsFn?: (options?: import('@polo-ai/session-tools-core').ListSessionsOptions) => import('@polo-ai/session-tools-core').ListSessionsResult;
  /** Resolve label display names to IDs. */
  resolveLabelsFn?: (labels: string[]) => import('@polo-ai/session-tools-core').ResolvedLabelsResult;
  /** Resolve a status display name to its ID. */
  resolveStatusFn?: (status: string) => import('@polo-ai/session-tools-core').ResolvedStatusResult;
  /** Send a message to another session (inter-session messaging). */
  sendAgentMessageFn?: (sessionId: string, message: string, attachments?: Array<{ path: string; name?: string }>) => Promise<void>;
  // Task pub/sub (POO-126) — wired to the workspace TaskSubscriptionManager.
  /** Subscribe the caller's session to another session's task events. */
  subscribeTaskFn?: (args: {
    targetSessionId: string;
    events?: Array<'status_changed' | 'completed' | 'failed' | 'custom'>;
    statuses?: string[];
    instruction?: string;
    mode?: 'once' | 'persistent';
    expiresAtMs?: number;
  }) => Promise<{ ok: true; subscriptionId: string; message: string } | { ok: false; error: string }>;
  /** Remove one of the caller session's subscriptions. */
  unsubscribeTaskFn?: (subscriptionId: string) => Promise<{ ok: boolean; error?: string }>;
  /** List subscriptions ('mine' = caller session, 'all' = workspace). */
  listTaskSubscriptionsFn?: (scope: 'mine' | 'all') => Promise<{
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
  /** Emit a task event for the CALLER's own session (wakes subscribers). */
  emitTaskEventFn?: (args: { type: 'completed' | 'failed' | 'custom'; detail?: string }) => Promise<{
    ok: boolean;
    error?: string;
    subscriberCount?: number;
  }>;
  /**
   * Activate a source in the running session (source_test auto-enable flow).
   * Wired by SessionManager to the per-session onSourceActivationRequest callback
   * plus a backend-aware readiness signal (Pi vs Claude).
   */
  activateSourceInSessionFn?: (sourceSlug: string) => Promise<{
    ok: boolean;
    reason?: string;
    availability?: 'immediate' | 'next-turn';
  }>;
  /** Get messaging bindings for a session. */
  getMessagingBindingsFn?: (sessionId: string) => Array<{ platform: string; channelId: string; threadId?: number; channelName?: string; enabled: boolean }>;
  /** Unbind messaging channels from a session. Returns count of removed bindings. */
  unbindMessagingChannelFn?: (sessionId: string, platform?: string) => number;
  /**
   * POO-552 (U6/D2): the `send_chat_file` execution entry — bound to THIS
   * session only (the callback carries no session id, so it can never aim
   * another session's channels). Wired by SessionManager through
   * guardManagedCallback (属主变更失效): path boundary + realpath +
   * O_NOFOLLOW + rate limit are judged HERE, then the verified request
   * forwards to the messaging registry's sendChatFileToSession. Absent =
   * the handler fails closed with plain words.
   */
  sendChatFileFn?: (input: { path: string; caption?: string }) => Promise<import('@polo-ai/session-tools-core').ChatFileSendResult>;
  /**
   * P1-3 canvas app data channel: push a freshly written app data file to the
   * app's mounted card(s) as a ui_state message. Wired by SessionManager to
   * the Electron-installed push hook; absent outside the desktop surface, in
   * which case update_app_data degrades to write-to-disk only.
   */
  notifyCanvasAppDataUpdatedFn?: (appId: string, dataPath: string) => number | void;
  /**
   * POO-286: desktop-host execution of the main-assistant host tools
   * (polo_image_generate / polo_image_batch / polo_publish_airdrop). Wired by
   * SessionManager (U4) to the session-scoped orchestration; absent outside
   * the desktop surface — executeAssistantHostTool then returns an explicit
   * "not available" tool text. Read at tool-call time, never cached.
   */
  executeHostTool?: ExecuteHostToolFn;
  /**
   * POO-286: save arbitrary bytes (e.g. browser screenshots, U6) into the
   * session working directory with the same strict path boundary as the host
   * tools. Wired alongside executeHostTool by SessionManager.
   */
  saveSessionFile?: SaveSessionFileFn;
  /**
   * POO-286 review R3: pre-resolve a save path against the session working
   * directory boundary WITHOUT writing (`resolveSessionWorkdirPath(...,
   * { mustExist: false, kind: 'file' })`). Wired alongside saveSessionFile by
   * SessionManager; `browser_tool screenshot --save` calls it BEFORE capturing
   * so an escaping or invalid path fails up front instead of after a wasted
   * screenshot. Throws `SessionWorkdirError` on rejection.
   */
  resolveSavePath?: (rawPath: string) => Promise<unknown>;
}

// Registry of callbacks keyed by sessionId
const sessionScopedToolCallbackRegistry = new Map<string, SessionScopedToolCallbacks>();

/**
 * R39-2: the authoritative per-session registration guard. SessionManager
 * installs this BEFORE Agent construction; every callback registered or
 * merged afterwards (backend core/plan/auth/query records, messaging,
 * browser panes, self-management, and any future record) is wrapped so the
 * guard runs at invocation, before the callback reads, mutates, dispatches
 * or publishes. The guard resolves the caller's CURRENT stable
 * transition/account/fence scope and throws on missing/stale scope —
 * deny-by-default.
 */
export type SessionScopedToolCallbackGuard = (callbackName: string) => void;

/**
 * R53: the guard store binds every installed guard to the IMMUTABLE owner
 * token of whoever installed it (the runtime construction or the manager's
 * pre-construction placeholder). Owner verification compares BOTH the record
 * lease owner AND the guard owner — a successor that replaced the guard
 * before publishing its record can no longer be merged into under the stale
 * owner, and the legitimate successor owner is not falsely rejected.
 */
interface SessionScopedToolCallbackGuardEntry {
  guard: SessionScopedToolCallbackGuard;
  ownerToken: string;
}

const sessionScopedToolCallbackGuards = new Map<string, SessionScopedToolCallbackGuardEntry>();

/**
 * R49/R51: the per-session OWNER LEASE — the installed (guard-wrapped)
 * record AND the guard snapshot taken at that registration, as ONE atomic
 * ownership pair, bound to an immutable RUNTIME OWNER TOKEN. Every
 * register/merge REPLACES the session's lease and returns it; owner-bound
 * cleanup CASses against the lease it captured. The guard is independently
 * replaceable state (a successor may install a newer guard before lazily
 * registering callbacks), so ALL THREE identities must match for a removal
 * to be authorized. A stale owner's merge against a successor's lease is
 * REJECTED outright.
 */
export type SessionScopedToolCallbackLease = import('./session-scoped-callback-lease.ts').SessionScopedToolCallbackLease & {
  record: SessionScopedToolCallbacks;
  guard: SessionScopedToolCallbackGuard | undefined;
};

const sessionScopedToolCallbackLeases = new Map<string, SessionScopedToolCallbackLease>();

export function installSessionScopedToolCallbackGuard(
  sessionId: string,
  guard: SessionScopedToolCallbackGuard,
  ownerToken: string,
): void {
  if (!ownerToken) {
    throw new Error(`SESSION_CALLBACK_OWNER_TOKEN_REQUIRED (session ${sessionId}: guard installation must carry the owner token)`);
  }
  sessionScopedToolCallbackGuards.set(sessionId, { guard, ownerToken });
  debug('session-scoped-tools', `Installed callback guard for session ${sessionId}`);
}

function applySessionScopedToolCallbackGuard(
  sessionId: string,
  callbacks: Partial<SessionScopedToolCallbacks>,
): Partial<SessionScopedToolCallbacks> {
  const entry = sessionScopedToolCallbackGuards.get(sessionId);
  if (!entry) return callbacks;
  const guard = entry.guard;
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(callbacks)) {
    wrapped[key] = typeof value === 'function'
      ? (...args: unknown[]) => {
          guard(`${sessionId}.${key}`);
          return (value as (...invokeArgs: unknown[]) => unknown)(...args);
        }
      : value;
  }
  return wrapped as Partial<SessionScopedToolCallbacks>;
}

/**
 * Register callbacks for a specific session. Every function-valued entry is
 * atomically wrapped with the installed per-session guard (R39-2).
 *
 * R48: returns the INSTALLED (guard-wrapped) record — the lease handle that
 * `unregisterSessionScopedToolCallbacksIf` compares against, so an owner can
 * clean up its own registration without ever touching a successor's.
 *
 * R53: the caller's immutable runtime owner token is REQUIRED — a
 * registration always takes ownership for that exact token (construction is
 * exclusive under the SessionManager's lifecycle lock). No token-less path
 * exists: an unattributable registration cannot be cleaned up owner-aware.
 */
export function registerSessionScopedToolCallbacks(
  sessionId: string,
  callbacks: SessionScopedToolCallbacks,
  ownerToken: string,
): SessionScopedToolCallbackLease {
  if (!ownerToken) {
    throw new Error(`SESSION_CALLBACK_OWNER_TOKEN_REQUIRED (session ${sessionId}: registration must carry the runtime owner token)`);
  }
  const installed = applySessionScopedToolCallbackGuard(sessionId, callbacks);
  // R52/R53: construction is exclusive (lifecycle lock) — a fresh
  // registration takes ownership with the caller's immutable runtime owner
  // token, which becomes BOTH the lease owner AND the guard owner.
  const lease: SessionScopedToolCallbackLease = {
    record: installed,
    guard: sessionScopedToolCallbackGuards.get(sessionId)?.guard,
    ownerToken,
  };
  sessionScopedToolCallbackRegistry.set(sessionId, installed);
  sessionScopedToolCallbackLeases.set(sessionId, lease);
  debug('session-scoped-tools', `Registered callbacks for session ${sessionId} (owner ${fingerprintOwnerToken(lease.ownerToken)})`);
  return lease;
}

/**
 * Merge additional callbacks into an existing session's callback set.
 * Used by the Electron session manager to add browser pane functions
 * after the agent has already registered its core callbacks. Merged
 * entries are guard-wrapped exactly like registered entries (R39-2).
 *
 * R53: OWNER-VERIFIED with a REQUIRED token. The merge is accepted only
 * when BOTH the live guard's owner AND the existing record lease's owner
 * equal the caller's token (or when nothing is registered yet — the caller
 * becomes the first owner). Comparing only the lease owner let a stale
 * runtime merge under a successor's freshly-installed guard, and falsely
 * rejected the legitimate successor.
 */
export function mergeSessionScopedToolCallbacks(
  sessionId: string,
  callbacks: Partial<SessionScopedToolCallbacks>,
  ownerToken: string,
): SessionScopedToolCallbackLease {
  if (!ownerToken) {
    throw new Error(`SESSION_CALLBACK_OWNER_TOKEN_REQUIRED (session ${sessionId}: merge must carry the runtime owner token)`);
  }
  const current = sessionScopedToolCallbackLeases.get(sessionId);
  const guardEntry = sessionScopedToolCallbackGuards.get(sessionId);
  const leaseOwnerMatches = current === undefined || current.ownerToken === ownerToken;
  const guardOwnerMatches = guardEntry === undefined || guardEntry.ownerToken === ownerToken;
  if (!leaseOwnerMatches || !guardOwnerMatches) {
    // R54: the error identifies ONLY the session and the mismatch category —
    // never the live or caller owner token values (authorization capabilities).
    throw new Error(`SESSION_CALLBACK_LEASE_OWNER_MISMATCH (session ${sessionId}: the live lease/guard owner is not the caller's runtime owner token)`);
  }
  const existing = sessionScopedToolCallbackRegistry.get(sessionId) ?? {};
  const merged = {
    ...existing,
    ...applySessionScopedToolCallbackGuard(sessionId, callbacks),
  };
  sessionScopedToolCallbackRegistry.set(sessionId, merged);
  // R49/R51: the merged record supersedes the previous one — the session's
  // lease is REPLACED and returned so the owner can re-bind it (per-turn
  // merges by a live backend keep the owner's lease current). The owner is
  // INVARIANT here: only the verified owner's token is ever bound.
  const lease: SessionScopedToolCallbackLease = {
    record: merged,
    guard: guardEntry?.guard,
    ownerToken,
  };
  sessionScopedToolCallbackLeases.set(sessionId, lease);
  debug('session-scoped-tools', `Merged callbacks for session ${sessionId} (owner ${fingerprintOwnerToken(lease.ownerToken)})`);
  return lease;
}

/**
 * Unregister callbacks for a session. Also clears the per-session
 * registration guard (cleanup on destroy/construction failure, R39-2).
 */
export function unregisterSessionScopedToolCallbacks(sessionId: string): void {
  sessionScopedToolCallbackLeases.delete(sessionId);
  sessionScopedToolCallbackRegistry.delete(sessionId);
  sessionScopedToolCallbackGuards.delete(sessionId);
  debug('session-scoped-tools', `Unregistered callbacks for session ${sessionId}`);
}

/**
 * R49/R51: atomic compare-and-unregister against a full OWNER LEASE — the
 * session's CURRENT (record, guard) pair must BOTH still be the expected
 * owner's. The guard is independently replaceable state: a successor owner
 * that has installed a newer guard (before lazily registering its own
 * callbacks) must never be erased by a stale owner's cleanup — in that case
 * the CAS fails and the caller skips its callback/guard face. A
 * GUARD-ONLY lease (record undefined) removes just the guard when nothing
 * was ever registered under it. Returns whether the removal happened.
 */
export function unregisterSessionScopedToolCallbacksIf(
  sessionId: string,
  expected: SessionScopedToolCallbackLease,
): boolean {
  // Compare the LIVE registry state (record + guard + owner token) against
  // the lease's INSTALL-TIME snapshot — never the lease object against
  // itself. Any drift (successor record, newer guard, different owner)
  // fails the CAS and the caller skips its callback/guard face.
  const liveRecord = sessionScopedToolCallbackRegistry.get(sessionId);
  const liveGuard = sessionScopedToolCallbackGuards.get(sessionId)?.guard;
  const liveLease = sessionScopedToolCallbackLeases.get(sessionId);
  const recordMatches = expected.record !== undefined
    ? liveRecord === expected.record
    : liveRecord === undefined;
  const guardMatches = expected.guard !== undefined
    ? liveGuard === expected.guard
    : liveGuard === undefined;
  const ownerMatches = liveLease !== undefined
    ? liveLease.ownerToken === expected.ownerToken
    : false;
  if (!recordMatches || !guardMatches || !ownerMatches) {
    return false;
  }
  sessionScopedToolCallbackLeases.delete(sessionId);
  unregisterSessionScopedToolCallbacks(sessionId)
  return true
}

/**
 * R51: the session's CURRENT owner lease (record + guard pair), or undefined
 * when nothing is registered. Owner-bound disposal paths capture this at
 * entry and CAS against it after their awaits.
 */
export function getSessionScopedToolCallbackLease(
  sessionId: string,
): SessionScopedToolCallbackLease | undefined {
  return sessionScopedToolCallbackLeases.get(sessionId);
}

/**
 * R49: the explicitly named UNCONDITIONAL whole-session teardown. Only for
 * full-session close paths that own every registration for the id — never on
 * default disposal paths (those use the lease CAS above).
 */
export function unregisterAllSessionScopedToolCallbacks(sessionId: string): void {
  unregisterSessionScopedToolCallbacks(sessionId)
}

/**
 * Get callbacks for a session
 */
export function getSessionScopedToolCallbacks(sessionId: string): SessionScopedToolCallbacks | undefined {
  return sessionScopedToolCallbackRegistry.get(sessionId);
}

/**
 * POO-503: the automations_* tools and their prompt guidance exist only
 * where the host stamped a delegation facade. An automation-run conversation
 * (and anything spawned from it) never gets one, so the tools are absent
 * from its tool list instead of visible-but-refusing.
 */
export function sessionAllowsProjectAutomations(sessionId: string): boolean {
  return typeof getSessionScopedToolCallbacks(sessionId)?.getProjectAutomationsFn === 'function'
}

/**
 * POO-260 U-C6 (D11): the session's personal-memory channel effectiveness —
 * drives the system-prompt guide section swap AND the backend's
 * allowMemoryTools tool-visibility arm. Absent registration = not effective.
 */
export function sessionMemoryChannelActive(sessionId: string): boolean {
  return getSessionScopedToolCallbacks(sessionId)?.memoryChannelActive?.() === true
}

/**
 * R53: OWNER-TOKEN compare-and-unregister — removes the session's ENTIRE
 * registry state (record + guard + lease) only while BOTH the live lease
 * owner AND the live guard owner equal `ownerToken`. This is the
 * construction-cleanup path for a runtime that registered its record but
 * threw before the lease was promoted to the ManagedSession (the exact
 * lease snapshot was never captured): ownership is proven by the immutable
 * token instead. A successor owner (fresh generation token) never matches,
 * so this can never erase a successor's state.
 */
export function unregisterSessionScopedToolCallbacksIfOwner(
  sessionId: string,
  ownerToken: string,
): boolean {
  const liveLease = sessionScopedToolCallbackLeases.get(sessionId);
  const guardEntry = sessionScopedToolCallbackGuards.get(sessionId);
  if (liveLease === undefined || liveLease.ownerToken !== ownerToken) return false;
  if (guardEntry === undefined || guardEntry.ownerToken !== ownerToken) return false;
  unregisterSessionScopedToolCallbacks(sessionId);
  return true;
}

/**
 * R52-A: GUARD-ONLY compare-and-unregister. Removes the per-session guard
 * ONLY while (a) the live guard is still exactly `expectedGuard` and (b) NO
 * callback record was ever registered (a present record means a successor
 * owner took the id — its registration must stay guarded, never unguarded by
 * a stale construction's cleanup). Returns whether the removal happened.
 */
export function unregisterSessionScopedToolGuardIf(
  sessionId: string,
  expectedGuard: SessionScopedToolCallbackGuard,
): boolean {
  if (sessionScopedToolCallbackRegistry.get(sessionId) !== undefined) {
    return false;
  }
  if (sessionScopedToolCallbackGuards.get(sessionId)?.guard !== expectedGuard) {
    return false;
  }
  sessionScopedToolCallbackGuards.delete(sessionId);
  debug('session-scoped-tools', `Removed guard-only lease for session ${sessionId}`);
  return true;
}

/**
 * R51: the session's installed GUARD (for guard-only lease cleanup).
 */
export function getSessionScopedToolCallbackGuard(
  sessionId: string,
): SessionScopedToolCallbackGuard | undefined {
  return sessionScopedToolCallbackGuards.get(sessionId)?.guard;
}
