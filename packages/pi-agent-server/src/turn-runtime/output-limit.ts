/**
 * POO-479 unit 1 — reply length by the REGISTERED value.
 *
 * The provider SDK caps every request at min(model.maxTokens, 32000) when the
 * caller does not pass maxTokens explicitly (pi-ai simple-options.js:4), so a
 * configured 65536/131072 never reached the wire. This module wraps
 * `session.agent.streamFn` — the single seam every model request flows
 * through (pi-agent-core agent.js:261 passes `this.streamFn` into the loop) —
 * and explicitly sends the registered limit on EVERY request:
 *
 *  - registered value: model.maxTokens > 0 ? model.maxTokens : 32000;
 *  - `TURN_RUNTIME_FLAGS.outputLimit === 'sdk_default'` rolls back to the SDK
 *    behaviour (no maxTokens option at all);
 *  - when the gateway rejects an explicit cap with a 400 that is NOT overflow,
 *    auth or rate-limit shaped, the request is transparently resent at the
 *    first downgrade-ladder value strictly below the rejected one
 *    (32000 → 16384 → 8192); rejected at the last rung → the ORIGINAL error
 *    surfaces unchanged (Plan Q1, risk #6: at most two cheap retries);
 *  - hooks report request issued / provider events / request end / limit
 *    changes — unit 3's watchdogs and the `retries` diag counter read them.
 *
 * The transparent resend stays BELOW the agent loop: the swallowed rejection
 * never becomes a message event, so the agent loop sees one continuous stream
 * and the user-visible turn is unaffected (plan §1, event-stream push queues
 * when nobody consumes).
 *
 * Scope and handoff conventions (POO-479 review round):
 *  - Guarantee scope = openai-completions-compatible gateways (Polo managed
 *    models go through this). The registered value goes out VERBATIM on
 *    anthropic-messages too (user-configured anthropic-messages endpoints
 *    flow through this wrapper the same way), but with BUDGET-BASED
 *    (non-adaptive) thinking every ladder rung is raised back up by the
 *    stacked thinking budget on the wire (measured, 65536 registered:
 *    32000 → 48384, 16384 → 32768, 8192 → 24576), so the ladder is
 *    imprecise on that API and `onLimitChange` records the NOMINAL values.
 *    Adaptive-thinking models are unaffected. Raising is unit 7 territory.
 *  - Production gateway rejection = EMPTY-BODY 400 (openai-node surfaces it
 *    as "400 status code (no body)"). The SDK's isContextOverflow matches
 *    that shape via its Cerebras pattern, so OVERFLOW_EXCLUSION_PATTERNS
 *    below filters that pattern out — for OUR gateway the same shape is the
 *    max_tokens rejection, not a context overflow.
 *  - When the ladder is exhausted the ORIGINAL error surfaces, and in
 *    production that error IS overflow-shaped ("400 status code (no body)").
 *    Overflow verdict (FINAL, POO-479 review round — unit 3 implements the
 *    logic; this module only documents it): TRUE overflow requires BOTH the
 *    error message matching the SDK overflow word list AND the context
 *    actually nearing the window (`contextTokens > contextWindow -
 *    reserveTokens`, the SAME formula as the pre-send check).
 *    `limitDowngrades > 0` with usage NOT near the window → an output-limit
 *    rejection: surface the original error, do NOT compact. Usage near the
 *    window → true overflow: compact and resend.
 *  - Under outputLimit='sdk_default' any raise is skipped, only reminders
 *    remain (unit 7 convention).
 *  - Hook failures are isolated: every hooks.* call is try/caught
 *    ("observation must never break the request path", mirroring
 *    shared/src/credentials/invocation-credential-proxy.ts, whose rejection
 *    logs go through writeDiagEvent the same way — NO environment gate).
 *    The failure is written through the leaf bridge
 *    shared/src/diagnostics/turn-runtime-diag.ts (diag.log where the diag
 *    log is enabled; unconditional stderr in the worker, which cannot import
 *    diag-log without dragging main-process-only native dependencies into
 *    its single-file bundle); the per-request issued/end logs the worker
 *    adds in session-server keep their POLO_TURN_RUNTIME_DEBUG gate.
 *  - The resend loop only follows STRICT downgrades: a policy-returned next
 *    value >= the rejected one stops the ladder and surfaces the original
 *    error (guards unit 7 extensions against an infinite resend loop).
 */
import {
  createAssistantMessageEventStream,
  getOverflowPatterns,
} from '@mariozechner/pi-ai';
import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Context,
  Api,
  Model,
  SimpleStreamOptions,
} from '@mariozechner/pi-ai';
import type { AgentSession } from '@mariozechner/pi-coding-agent';
import type { AgentMessage, StreamFn } from '@mariozechner/pi-agent-core';
import { OUTPUT_LIMITS } from './params.ts';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import { writeTurnRuntimeDiagEvent } from '../../../shared/src/diagnostics/turn-runtime-diag.ts';
import { calculateContextTokens, estimateTokens } from '@mariozechner/pi-coding-agent';
import {
  applyMicrocompact,
  buildClearedPlaceholder,
  estimateRequestTokens,
  planMicrocompact,
  toolResultText,
  type MicrocompactPressureReadings,
} from './microcompact.ts';

/** The registered per-request output limit for a model (plan Q1). */
export function registeredOutputLimit(model: Model<Api>): number {
  return model.maxTokens > 0 ? model.maxTokens : OUTPUT_LIMITS.unregisteredDefault;
}

/**
 * The text the SDK's convertToLlm prefixes onto a compactionSummary message
 * when shaping the request copy (pi-coding-agent core/messages.ts's
 * COMPACTION_SUMMARY_PREFIX — the package root does not re-export the
 * constant and its exports map forbids the deep import, so the value is
 * pinned here). output-limit.microcompact.test.ts derives the prefix from
 * the SDK's own convertToLlm output and asserts this copy byte-for-byte, so
 * an upstream wording change cannot silently disable the staleness guard.
 */
export const SDK_COMPACTION_SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';

/**
 * The downgrade/raise decision surface. Kept as an injectable object so the
 * wire tests (and unit 7's raise ladder) can drive it without HTTP.
 */
export interface OutputLimitPolicy {
  /** MaxTokens to send for THIS request; consumes a pending override if one was set. */
  effective(model: Model<Api>): number;
  /** Override the limit for the next request only (undefined = clear). */
  setNextRequestMaxTokens(n?: number): void;
  /** A requested cap was rejected: the next value to try, or null to surface the error. */
  onRejected(model: Model<Api>, requested: number): number | null;
  /**
   * POO-480 unit 7 (thinking-only retries): the raise-ladder value for the
   * next request — the first `thinkingRaiseLadder` entry strictly above the
   * current effective value and not above the recorded rejection ceiling —
   * or null when no higher rung exists (retry at the current value, reminder
   * only).
   */
  nextRaise(model: Model<Api>): number | null;
}

export function createOutputLimitPolicy(): OutputLimitPolicy {
  let nextRequestOverride: number | undefined;
  /** The value the last ACTUAL request used (overrides included). */
  let lastEffective: number | undefined;
  /** The value in effect BEFORE the last override was consumed (the raise fallback returns here). */
  let preOverrideEffective: number | undefined;
  /** A rejected raise records its value here: no future raise may reach it. */
  let raiseCeiling: number | undefined;
  return {
    effective(model) {
      if (nextRequestOverride !== undefined) {
        const value = nextRequestOverride;
        nextRequestOverride = undefined;
        preOverrideEffective = lastEffective;
        lastEffective = value;
        return value;
      }
      const registered = registeredOutputLimit(model);
      lastEffective = registered;
      return registered;
    },
    setNextRequestMaxTokens(n) {
      nextRequestOverride = n;
    },
    nextRaise(model) {
      const current = lastEffective ?? registeredOutputLimit(model);
      // The ceiling EXCLUDES the rejected value itself: a cap the gateway
      // rejected must never be raised into again.
      const ceiling = raiseCeiling ?? Number.POSITIVE_INFINITY;
      return OUTPUT_LIMITS.thinkingRaiseLadder.find(value => value > current && value < ceiling) ?? null;
    },
    onRejected(model, requested) {
      if (requested > registeredOutputLimit(model)) {
        // Unit 7: a rejected RAISE falls back to the value in effect before
        // the raise (plan Q1/Q5: 升档被拒退回上一有效值) and records the
        // ceiling — no further raise reaches the rejected value again.
        raiseCeiling = requested;
        const fallback = preOverrideEffective !== undefined && preOverrideEffective < requested
          ? preOverrideEffective
          : null;
        if (fallback !== null) lastEffective = fallback;
        return fallback;
      }
      const next = OUTPUT_LIMITS.downgradeLadder.find(value => value < requested) ?? null;
      if (next !== null) lastEffective = next;
      return next;
    },
  };
}

/** Observability seam for unit 3 (watchdogs + retries counter). Unit 1 logs. */
export interface OutputLimitHooks {
  /** A model request was actually issued (watchdog base time). */
  onRequestIssued?(info: { model: string; maxTokens: number | undefined }): void;
  /** Every provider stream event of the request that the loop will see. */
  onProviderEvent?(event: AssistantMessageEvent): void;
  /** One attempt finished (per transparent resend — not per user-visible turn). */
  onRequestEnd?(info: {
    model: string;
    maxTokens: number | undefined;
    outcome: 'done' | 'error' | 'aborted' | 'no_terminal';
  }): void;
  /**
   * The explicit cap moved. `'downgrade'` = the transparent ladder resend;
   * `'raise_fallback'` (POO-480 review P3-1) = a rejected RAISE fell back to
   * the pre-raise value — the raised cap never took effect, so it is NOT a
   * downgrade: `auto.limitDowngrades` (and unit 8's retries aggregate on the
   * new definition) counts true downgrades only.
   */
  onLimitChange?(info: { kind: 'downgrade' | 'raise_fallback'; from: number; to: number; model: string }): void;
}

/**
 * Gateway 400 classification (plan Q1 / risk #6).
 *
 * openai-node formats HTTP failures as `<status> <message>` (APIError.makeMessage),
 * so the status can be parsed off the leading digits. The production gateway
 * rejection is an EMPTY-BODY 400, which openai-node surfaces as
 * `400 status code (no body)` (the `http 400: ` text once seen in probe logs
 * was the probe script's own log prefix, not gateway content — the JSON-body
 * fixture in output-limit.loopback.test.ts keeps that shape covered anyway).
 * A message qualifies for the downgrade ladder when it carries a 400 status,
 * is not overflow-shaped (pi-ai OVERFLOW_PATTERNS minus the Cerebras
 * `4xx ... (no body)` pattern — an empty-body 400 from OUR gateway is the
 * max_tokens rejection, not a context overflow), and is not auth/rate-limit
 * shaped (those are retried or surfaced verbatim, never "fixed" silently).
 */
const AUTH_ERROR_PATTERNS = [
  /\b401\b/, /\b403\b/, /unauthorized/i, /invalid api key/i, /invalid_api_key/i,
  /authentication/i, /permission denied/i, /forbidden/i,
];
/**
 * Rate-limit / throttling shapes. Exported for the turn runtime's overflow
 * judgment (plan Q3: the overflow word list never classifies a throttling
 * error as context overflow).
 */
export const RATE_LIMIT_ERROR_PATTERNS = [
  /\b429\b/, /rate limit/i, /too many requests/i, /quota/i, /throttl/i,
];
const OVERFLOW_EXCLUSION_PATTERNS: RegExp[] = getOverflowPatterns()
  // The Cerebras pattern classifies an empty-body 4xx as context overflow —
  // for Polo's gateway the same shape is the max_tokens rejection. Everything
  // else (prompt too long, exceeds context window, …) stays excluded.
  .filter(pattern => !/no body/i.test(pattern.source));
const BAD_REQUEST_PATTERNS = [/\b400\b/, /bad request/i];
const STATUS_PREFIX_PATTERN = /^(\d{3})\s/;

export function isMaxTokensRejection(errorMessage: string | undefined): boolean {
  if (!errorMessage) return false;
  const status = STATUS_PREFIX_PATTERN.exec(errorMessage)?.[1];
  const isBadRequest = status === '400' || BAD_REQUEST_PATTERNS.some(p => p.test(errorMessage));
  if (!isBadRequest) return false;
  const isOverflow = OVERFLOW_EXCLUSION_PATTERNS.some(p => p.test(errorMessage));
  if (isOverflow) return false;
  const isAuth = AUTH_ERROR_PATTERNS.some(p => p.test(errorMessage));
  const isRateLimit = RATE_LIMIT_ERROR_PATTERNS.some(p => p.test(errorMessage));
  return !isAuth && !isRateLimit;
}

/**
 * Hook isolation ("observation must never break the request path", mirroring
 * shared/src/credentials/invocation-credential-proxy.ts): a hook that throws
 * is a bug in the observer, never a reason to break the request, the stream
 * forwarding or a transparent resend. Recorded as a `turn_runtime_hook_failed`
 * diagnostic event through the leaf bridge (diag.log where the diag log is
 * enabled; unconditional stderr in the worker — see turn-runtime-diag.ts) and
 * dropped. NO environment gate. Machine tokens only: the hook name plus a
 * bounded scrubbed summary, never event payloads.
 */
function callHook<K extends keyof OutputLimitHooks>(
  hooks: OutputLimitHooks,
  key: K,
  ...args: Parameters<NonNullable<OutputLimitHooks[K]>>
): void {
  const hook = hooks[key] as ((...hookArgs: unknown[]) => void) | undefined;
  if (!hook) return;
  try {
    hook(...args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeTurnRuntimeDiagEvent({
      event: 'turn_runtime_hook_failed',
      hook: String(key),
      reason: message.length > 200 ? message.slice(0, 197) + '…' : message,
    });
  }
}

const INSTALLED = new WeakSet<object>();

/**
 * Install the explicit-maxTokens wrapper on the session's agent. Idempotent
 * (a second call on the same session is a no-op). The wrapper preserves the
 * SDK failure semantics for streamFn-level rejections: an inner promise that
 * rejects BEFORE returning a stream propagates exactly like the un-wrapped
 * streamFn would (agent.js runWithFailure path).
 */
export function installOutputLimitStream(
  session: AgentSession,
  policy: OutputLimitPolicy,
  hooks: OutputLimitHooks = {},
): void {
  if (INSTALLED.has(session)) return;
  INSTALLED.add(session);
  const innerStreamFn: StreamFn = session.agent.streamFn;
  session.agent.streamFn = (model, context, options) =>
    runWithExplicitOutputLimit(innerStreamFn, model, context, options ?? {}, policy, hooks);
}

function resolveRequestedMaxTokens(model: Model<Api>, policy: OutputLimitPolicy): number | undefined {
  // effective() must be called FIRST so a pending override is consumed even
  // in sdk_default mode — a "next request only" override must never leak onto
  // a later request. In sdk_default mode the consumed value is discarded:
  // the flag rolls the whole explicit-cap feature back to the SDK behaviour
  // (no maxTokens option; the provider falls back to min(registered, 32000)).
  const requested = policy.effective(model);
  if (TURN_RUNTIME_FLAGS.outputLimit === 'sdk_default') return undefined;
  return requested;
}

async function runWithExplicitOutputLimit(
  innerStreamFn: StreamFn,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  policy: OutputLimitPolicy,
  hooks: OutputLimitHooks,
): Promise<AssistantMessageEventStream> {
  let requested = resolveRequestedMaxTokens(model, policy);
  const outer = createAssistantMessageEventStream();

  const issueRequest = (maxTokens: number | undefined) => {
    callHook(hooks, 'onRequestIssued', { model: model.id, maxTokens });
    return innerStreamFn(
      model,
      context,
      maxTokens === undefined ? options : { ...options, maxTokens },
    );
  };

  let stream: AssistantMessageEventStream = await issueRequest(requested);

  let forwardedTerminal = false;
  void (async () => {
    for (;;) {
      let sawContent = false;
      let terminal: Extract<AssistantMessageEvent, { type: 'done' | 'error' }> | null = null;
      for await (const event of stream) {
        if (event.type === 'done' || event.type === 'error') {
          terminal = event;
          break;
        }
        sawContent = true;
        callHook(hooks, 'onProviderEvent', event);
        outer.push(event);
      }

      if (!terminal) {
        // Defensive: the SDK always ends with a terminal event. One that
        // didn't must still terminate the turn — a bare end() would leave the
        // agent loop hanging on stream.result().
        callHook(hooks, 'onRequestEnd', { model: model.id, maxTokens: requested, outcome: 'no_terminal' });
        forwardedTerminal = true;
        outer.push(errorEventFor(new Error('POO-479: provider stream ended without a terminal event'), model));
        return;
      }

      const rejectedMaxTokens = terminal.type === 'error'
        && !sawContent
        && requested !== undefined
        && isMaxTokensRejection(terminal.error.errorMessage)
        ? requested
        : undefined;

      if (rejectedMaxTokens !== undefined) {
        const next = policy.onRejected(model, rejectedMaxTokens);
        // Explicit upper bound on the resend loop: only a STRICT downgrade is
        // followed. A policy that answers with the same value — or with a
        // raise (unit 7 territory) — must not loop the request; the ladder
        // stops here and the ORIGINAL error surfaces unchanged.
        if (next !== null && next < rejectedMaxTokens) {
          callHook(hooks, 'onRequestEnd', { model: model.id, maxTokens: rejectedMaxTokens, outcome: 'error' });
          // P3-1: a rejection ABOVE the registered value was a RAISE attempt
          // (unit 7) — its fallback is reported as 'raise_fallback', not as a
          // downgrade, so the downgrade counter stays true downgrades only.
          callHook(hooks, 'onLimitChange', {
            kind: rejectedMaxTokens > registeredOutputLimit(model) ? 'raise_fallback' : 'downgrade',
            from: rejectedMaxTokens,
            to: next,
            model: model.id,
          });
          requested = next;
          try {
            stream = await issueRequest(requested);
            continue;
          } catch (error) {
            // A resend failing at the streamFn level (auth/connectivity):
            // surface it as the terminal error event, mirroring the
            // stream-level error shape the providers themselves push.
            callHook(hooks, 'onRequestEnd', { model: model.id, maxTokens: requested, outcome: 'error' });
            forwardedTerminal = true;
            outer.push(errorEventFor(error, model));
            return;
          }
        }
      }

      callHook(hooks, 'onRequestEnd', {
        model: model.id,
        maxTokens: requested,
        outcome: terminal.type === 'done'
          ? (terminal.message.stopReason === 'aborted' ? 'aborted' : 'done')
          : 'error',
      });
      callHook(hooks, 'onProviderEvent', terminal);
      forwardedTerminal = true;
      outer.push(terminal);
      return;
    }
  })().catch(() => {
    // The forwarding loop itself must never throw into the void: any
    // unexpected failure ends the outer stream as an error turn.
    if (!forwardedTerminal) {
      outer.push(errorEventFor(new Error('POO-479: output-limit forwarding failed'), model));
    }
  });

  return outer;
}

function errorEventFor(error: unknown, model: Model<Api>): AssistantMessageEvent {
  const message: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: '' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
  return { type: 'error', reason: 'error', error: message };
}

// ---------------------------------------------------------------------------
// POO-568 A3 — pressure-triggered microcompact (wraps OUTSIDE/UPSTREAM of the
// output-limit wrapper; see installMicrocompactStream)
// ---------------------------------------------------------------------------

export interface MicrocompactClearedInfo {
  clearedToolCallIds: string[];
  /** Absolute paths the full texts were persisted to (原始绝对路径). */
  files: string[];
  tokensSaved: number;
}

/**
 * The I/O and seam surface the wrapper needs, supplied by the session-server
 * wiring (this module stays free of session/config imports):
 *  - contextWindow / reserveTokens: the SAME two knobs as the pre-send
 *    compaction threshold;
 *  - writeClearedResult: persists one cleared result's FULL text before it
 *    leaves the request; returning null (write failed) keeps that result
 *    uncleared — a placeholder must never point at a missing file;
 *  - onCleared: one fires per applied clear (jsonl event emission).
 */
export interface MicrocompactStreamDeps {
  contextWindow(): number;
  reserveTokens(): number;
  writeClearedResult(candidate: { toolCallId: string; toolName: string; text: string }): string | null;
  onCleared?(info: MicrocompactClearedInfo): void;
  /**
   * POO-568 review P1-3: the operational compaction-automation switch, read
   * PER REQUEST. The main process flips the switch at any moment while the
   * worker only re-reads its init value at session creation — judging the
   * switch here (instead of only at install time) closes that window: a
   * mid-run flip takes effect on the NEXT request in both directions.
   * Absent → enabled (the install-time engineering gate already ran).
   */
  enabled?: () => boolean;
}

/**
 * Per-install request-transform state (POO-568 review P1-2/P1-1):
 *  - emittedClearedIds: toolCallIds an event already listed. The SESSION state
 *    never shrinks (only request copies are slimmed), so every pressure
 *    request re-plans the same candidates — the event must fire only when the
 *    cleared set GROWS, listing only the newly cleared ids (unchanged set =
 *    zero events).
 *  - clearedPaths: the absolute path each emitted id's full text lives at.
 *    Reused on later requests so the placeholder stays byte-identical without
 *    calling the writer again (unchanged set = zero disk writes).
 *  - calibrationAnnounced: the P1-1 self-calibration records its first
 *    effective value once, for acceptance reconciliation.
 *  - lastEmittedEstimate / lastEmittedMessageCount (review round 2, defect 1):
 *    the message estimate of the request this install LAST let through —
 *    cleared slots counted at their placeholder size — and its message count.
 *    The calibration overhead is usage − THIS value (the estimate of the
 *    request the provider's usage actually describes), never the current
 *    copy's raw estimate: after a slim request the raw copy is already back
 *    above the trigger, so max(0, usage − rawEstimate) would clamp to 0,
 *    drop the reading below the threshold, let the next request go out FAT
 *    and re-cross the window (the slim/fat oscillation the review measured).
 */
interface MicrocompactRequestState {
  emittedClearedIds: Set<string>;
  clearedPaths: Map<string, string>;
  calibrationAnnounced: boolean;
  lastEmittedEstimate: number | undefined;
  lastEmittedMessageCount: number | undefined;
}

const MICROCOMPACT_INSTALLED = new WeakSet<object>();

/**
 * Wrap `session.agent.streamFn` so EVERY model request flows through the
 * microcompact transform FIRST (install AFTER installOutputLimitStream —
 * the transform therefore runs UPSTREAM of / outside the output-limit
 * wrapper: the wrapper's transparent ladder resend reuses the
 * ALREADY-transformed request copy rather than re-applying the transform;
 * deterministic placeholders keep those resent bytes identical).
 *
 * Invariants (plan 最易做错 #4):
 *  - Only the REQUEST COPY is reshaped: a fresh Context object with a fresh
 *    messages array; session state and the caller's Context are untouched.
 *  - Deterministic: the cleared-file name derives from the toolCallId
 *    (cleared_*.txt), so an applied clear yields byte-stable request
 *    prefixes → the prompt cache keeps hitting on the NEXT request.
 *  - Idempotent: already-cleared placeholders are never re-planned.
 *  - Bounded amplification (review P1-2): the session state never shrinks,
 *    so every pressure request re-plans the same candidates — disk writes
 *    are skipped for already-cleared ids and the jsonl event fires only when
 *    the cleared set grows (listing the new ids only). Unchanged set = zero
 *    writes, zero events.
 *  - Failure isolation: an unexpected transform error is a one-line diag
 *    event (`microcompact_failed`) and the ORIGINAL context goes out.
 */
export function installMicrocompactStream(
  session: { agent: { streamFn: StreamFn } },
  deps: MicrocompactStreamDeps,
): void {
  if (!TURN_RUNTIME_FLAGS.compactionAutomation) return;
  if (MICROCOMPACT_INSTALLED.has(session)) return;
  MICROCOMPACT_INSTALLED.add(session);
  const innerStreamFn: StreamFn = session.agent.streamFn;
  const state: MicrocompactRequestState = {
    emittedClearedIds: new Set(),
    clearedPaths: new Map(),
    calibrationAnnounced: false,
    lastEmittedEstimate: undefined,
    lastEmittedMessageCount: undefined,
  };
  session.agent.streamFn = (model, context, options) =>
    innerStreamFn(model, microcompactContext(context, deps, state), options ?? {});
}

/**
 * The last valid assistant usage in the request copy — its context total via
 * SDK calculateContextTokens plus the message INDEX it sits at (the
 * staleness guard needs the position, not just the value). The SAME source
 * the pre-send compaction threshold reads — compaction.ts's
 * estimateContextTokensOfMessages 口径: aborted/error placeholders and
 * usage-less messages are skipped. Undefined when no valid usage exists
 * (fresh session).
 */
function lastAssistantUsageContextTokens(
  messages: readonly AgentMessage[],
): { tokens: number; index: number } | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as unknown as
      | { role?: string; stopReason?: string; usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number } }
      | undefined;
    if (message?.role !== 'assistant') continue;
    if (message.stopReason === 'aborted' || message.stopReason === 'error') continue;
    if (!message.usage || typeof message.usage !== 'object') continue;
    const usage = message.usage;
    return {
      tokens: calculateContextTokens({
        totalTokens: usage.totalTokens ?? 0,
        input: usage.input ?? 0,
        output: usage.output ?? 0,
        cacheRead: usage.cacheRead ?? 0,
        cacheWrite: usage.cacheWrite ?? 0,
      } as Parameters<typeof calculateContextTokens>[0]),
      index,
    };
  }
  return undefined;
}

/** Flat text of a user-message content (string or text blocks; others ignored). */
function messageTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      text += (block as { text?: unknown }).text ?? '';
    }
  }
  return text;
}

/**
 * P1-1 review round 2, defect 2 — guard ①: whether the copy's last valid
 * usage is STALE — a compaction summary with a timestamp at or after it.
 * The copy sees the SDK's convertToLlm shape — a compactionSummary message
 * arrives as a USER message whose text starts with
 * SDK_COMPACTION_SUMMARY_PREFIX — and the judgment mirrors compaction.ts's
 * hasCompactionAfterLastUsage (the SDK's own staleness check:
 * `assistantMessage.timestamp <= compaction timestamp`): the kept tail
 * still carries PRE-compaction usage, and calibrating against it would read
 * the huge pre-compaction request as today's occupancy (clearing results in
 * a ~43k-token context, as the review's probe measured).
 */
function hasCompactionAfterLastUsageInCopy(
  messages: readonly AgentMessage[],
  lastUsage: { tokens: number; index: number },
): boolean {
  const usageMessage = messages[lastUsage.index] as unknown as { timestamp?: number } | undefined;
  const lastUsageAt = usageMessage?.timestamp ?? -1;
  let lastCompactionAt: number | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as unknown as
      | { role?: string; timestamp?: number; content?: unknown }
      | undefined;
    if (message?.role !== 'user') continue;
    if (!messageTextOf(message.content).startsWith(SDK_COMPACTION_SUMMARY_PREFIX)) continue;
    lastCompactionAt = message.timestamp ?? -1;
    break;
  }
  if (lastCompactionAt === undefined) return false;
  return lastUsageAt <= lastCompactionAt;
}

/** Transform one request's context copy, or return it unchanged. */
function microcompactContext(context: Context, deps: MicrocompactStreamDeps, state: MicrocompactRequestState): Context {
  try {
    // P1-3: the operational switch is judged PER REQUEST, before any dep read
    // — off → the untouched context object goes out (byte-identical to the
    // pre-feature path). Inside the try (review round 2 P2-2): a throwing
    // enabled() is an observer bug, isolated like every other dep read.
    if (deps.enabled?.() === false) {
      // A bypassed request still shapes the provider's next usage — the
      // recorded emission goes stale, so drop it (the next enabled request
      // falls back to the pure estimate for one round rather than calibrate
      // against an unrelated emission).
      state.lastEmittedEstimate = undefined;
      state.lastEmittedMessageCount = undefined;
      return context;
    }
    const messageEstimate = estimateRequestTokens(context.messages);
    // P1-1 self-calibration (review round 2 rework): the message-copy
    // estimate (chars/4 over the messages only) systematically lags the
    // pre-send compaction check, which reads provider usage including the
    // fixed per-request overhead (system prompt, tool definitions, skill
    // catalog) — and Chinese text halves the chars/4 guess. The fixed-
    // overhead term is usage − the estimate of the request this install
    // LAST EMITTED (cleared slots at placeholder size) — the request the
    // usage value actually describes. The usage value itself is NEVER the
    // reading and the subtrahend is NEVER the current copy's raw estimate:
    // after a slim request the raw copy is back above the trigger, so
    // max(0, usage − rawEstimate) would clamp to 0 and swing the reading
    // between slim and fat (review round 2, defect 1).
    const usage = lastAssistantUsageContextTokens(context.messages);
    const recordedEstimate = state.lastEmittedEstimate;
    const recordedCount = state.lastEmittedMessageCount;
    const emissionRecorded = recordedEstimate !== undefined && recordedCount !== undefined;
    let contextTokens = messageEstimate;
    if (usage === undefined) {
      // No occupancy evidence beyond the message estimate (first request /
      // usage-less history): pure estimate fallback, one diag line per such
      // request for the acceptance ledger.
      writeTurnRuntimeDiagEvent({
        event: 'microcompact_estimate_fallback',
        reason: `no assistant usage in request copy; messages-estimate ${messageEstimate} tokens`,
      });
    } else if (!emissionRecorded) {
      // Usage exists but this install never recorded an emitted-request
      // estimate (first request through a fresh install / just re-enabled):
      // no honest subtrahend — pure estimate.
      writeTurnRuntimeDiagEvent({
        event: 'microcompact_estimate_fallback',
        reason: `no last-emitted estimate recorded yet; messages-estimate ${messageEstimate} tokens`,
      });
    } else if (hasCompactionAfterLastUsageInCopy(context.messages, usage)) {
      // P1-1 review round 2, defect 2 — guard ①: a compaction summary at or
      // after the last usage → that usage is PRE-compaction kept-tail
      // staleness (same judgment as compaction.ts's
      // hasCompactionAfterLastUsage); reading it as current occupancy would
      // clear results in a small post-compaction context and record a bogus
      // calibration.
      writeTurnRuntimeDiagEvent({
        event: 'microcompact_estimate_fallback',
        reason: `compaction after the last usage (stale pre-compaction usage); messages-estimate ${messageEstimate} tokens`,
      });
    } else if (context.messages.length < recordedCount) {
      // P1-1 review round 2, defect 2 — guard ②: fewer messages than the
      // last emitted request → a compaction or truncation happened upstream;
      // neither the recorded emission nor the usage describes this copy.
      writeTurnRuntimeDiagEvent({
        event: 'microcompact_estimate_fallback',
        reason: `request copy holds fewer messages than the last emitted request (${context.messages.length} < ${recordedCount}); messages-estimate ${messageEstimate} tokens`,
      });
    } else {
      const overhead = Math.max(0, usage.tokens - recordedEstimate);
      contextTokens = messageEstimate + overhead;
      if (overhead > 0 && !state.calibrationAnnounced) {
        state.calibrationAnnounced = true;
        writeTurnRuntimeDiagEvent({
          event: 'microcompact_estimate_calibrated',
          reason: `fixed-overhead calibration ${overhead} tokens (usage ${usage.tokens} − last-emitted estimate ${recordedEstimate})`,
        });
      }
    }
    const readings: MicrocompactPressureReadings = {
      // The occupancy reading is THIS request's raw message estimate — pure
      // and deterministic per request (no staleness), same estimator as the
      // envelope threshold — plus the fixed-overhead calibration above.
      contextTokens,
      contextWindow: deps.contextWindow(),
      reserveTokens: deps.reserveTokens(),
    };
    const plan = planMicrocompact(context.messages, readings);
    // Record what THIS request leaves as its emitted message estimate —
    // cleared slots at their placeholder size — and its message count: the
    // calibration subtrahend of the NEXT request (review round 2, defect 1).
    const recordEmittedEstimate = (emittedEstimate: number): void => {
      state.lastEmittedEstimate = Math.max(0, emittedEstimate);
      state.lastEmittedMessageCount = context.messages.length;
    };
    if (plan.decision !== 'applied' || plan.candidates.length === 0) {
      recordEmittedEstimate(messageEstimate);
      return context;
    }

    const replacements: Array<{ index: number; path: string; estTokens: number }> = [];
    const newlyCleared: Array<{ toolCallId: string; path: string; estTokens: number }> = [];
    for (const candidate of plan.candidates) {
      const message = context.messages[candidate.index] as unknown as
        | { role?: string; content?: readonly unknown[] }
        | undefined;
      if (!message || message.role !== 'toolResult') continue;
      const text = toolResultText(message.content ?? []);
      if (!text) continue;
      // P1-2: an already-emitted id keeps its recorded path — the placeholder
      // stays byte-identical WITHOUT another disk write.
      let path: string | null | undefined = state.clearedPaths.get(candidate.toolCallId);
      if (path === undefined) {
        path = deps.writeClearedResult({
          toolCallId: candidate.toolCallId,
          toolName: candidate.toolName,
          text,
        });
        // Write failed → the full text would be lost: keep the result as-is.
        if (!path) continue;
      }
      replacements.push({ index: candidate.index, path, estTokens: candidate.estTokens });
      if (!state.emittedClearedIds.has(candidate.toolCallId)) {
        newlyCleared.push({ toolCallId: candidate.toolCallId, path, estTokens: candidate.estTokens });
      }
    }
    if (replacements.length === 0) {
      recordEmittedEstimate(messageEstimate);
      return context;
    }

    // P2-3 (review round 2): clearedToolCallIds is deliberately NOT
    // destructured — the jsonl event lists newlyCleared only (P1-2), while
    // applyMicrocompact's own list would re-count every already-cleared
    // re-application.
    const { messages: next } = applyMicrocompact(context.messages, replacements);
    // P1-2: the event fires only when the cleared set GREW, listing the new
    // ids only — an unchanged set emits nothing (and wrote nothing above).
    if (newlyCleared.length > 0) {
      for (const cleared of newlyCleared) {
        state.emittedClearedIds.add(cleared.toolCallId);
        state.clearedPaths.set(cleared.toolCallId, cleared.path);
      }
      // P2-6: tokensSaved is recomputed from the candidates ACTUALLY cleared
      // (writes succeeded) minus their placeholder cost — the plan's number
      // assumes every planned candidate landed.
      const tokensSaved = Math.max(0, newlyCleared.reduce((sum, cleared) => {
        const placeholderCost = estimateTokens({
          role: 'user',
          content: buildClearedPlaceholder(cleared.path, cleared.estTokens),
          timestamp: 0,
        } as Parameters<typeof estimateTokens>[0]);
        return sum + cleared.estTokens - placeholderCost;
      }, 0));
      try {
        deps.onCleared?.({
          clearedToolCallIds: newlyCleared.map(cleared => cleared.toolCallId),
          files: newlyCleared.map(cleared => cleared.path),
          tokensSaved,
        });
      } catch {
        // Observability must never break the request path.
      }
    }
    recordEmittedEstimate(messageEstimate - replacements.reduce((sum, replacement) => {
      const placeholderCost = estimateTokens({
        role: 'user',
        content: buildClearedPlaceholder(replacement.path, replacement.estTokens),
        timestamp: 0,
      } as Parameters<typeof estimateTokens>[0]);
      return sum + replacement.estTokens - placeholderCost;
    }, 0));
    // Fresh Context object — the caller's context is never mutated.
    // (AgentMessage[] ⊇ Message[]: the narrowed toolResults stay Messages.)
    return { ...context, messages: next as unknown as Context['messages'] };
  } catch (error) {
    // The emitted estimate could not be established — drop the recorded
    // values (the next request falls back to the pure estimate instead of
    // calibrating against an unknown emission).
    state.lastEmittedEstimate = undefined;
    state.lastEmittedMessageCount = undefined;
    const reason = error instanceof Error ? error.message : String(error);
    writeTurnRuntimeDiagEvent({
      event: 'microcompact_failed',
      reason: reason.length > 200 ? reason.slice(0, 197) + '…' : reason,
    });
    return context;
  }
}
