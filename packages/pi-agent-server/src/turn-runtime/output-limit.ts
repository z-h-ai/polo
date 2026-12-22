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
import type { StreamFn } from '@mariozechner/pi-agent-core';
import { OUTPUT_LIMITS } from './params.ts';
import { TURN_RUNTIME_FLAGS } from '../../../shared/src/turn-runtime-flags.ts';
import { writeTurnRuntimeDiagEvent } from '../../../shared/src/diagnostics/turn-runtime-diag.ts';

/** The registered per-request output limit for a model (plan Q1). */
export function registeredOutputLimit(model: Model<Api>): number {
  return model.maxTokens > 0 ? model.maxTokens : OUTPUT_LIMITS.unregisteredDefault;
}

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
