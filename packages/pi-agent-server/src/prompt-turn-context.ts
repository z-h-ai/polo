import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentSession } from '@mariozechner/pi-coding-agent';
import { resolveTurnRuntimeParams } from './turn-runtime/params.ts';

export interface PromptTurnContext { readonly turnId: string; closed: boolean }

/** A queued prompt keeps its producer identity through every SDK/tool await. */
export class PromptTurnContexts {
  private storage = new AsyncLocalStorage<PromptTurnContext>();
  private contexts = new Set<PromptTurnContext>();
  private tail: Promise<void> = Promise.resolve();
  private active: PromptTurnContext | null = null;

  run<T>(turnId: string, operation: () => Promise<T>, settle?: () => Promise<void>): Promise<T> {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(turnId)) return Promise.reject(new Error('Missing original prompt turn identity'));
    const context = { turnId, closed: false };
    this.contexts.add(context);
    const result = this.tail.then(() => this.storage.run(context, async () => {
      try { this.assert(context); this.active = context; return await operation(); }
      finally {
        // SDK prompt completion can precede its queued terminal events. Keep
        // this original identity and FIFO slot until that producer is drained.
        try { await settle?.(); }
        finally { context.closed = true; this.contexts.delete(context); if (this.active === context) this.active = null; }
      }
    }));
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  capture(): PromptTurnContext {
    const context = this.storage.getStore();
    if (!context) throw new Error('Tool has no original prompt turn identity');
    this.assert(context);
    return context;
  }

  assert(context: PromptTurnContext, signal?: AbortSignal): void {
    if (context.closed || !this.contexts.has(context) || signal?.aborted) throw new Error('The original prompt turn was ended or aborted');
  }

  abort(): void { for (const context of this.contexts) context.closed = true; }

  /** An old abort cannot cancel B; B also cannot start until A's SDK abort settles. */
  async abortAndDrain(turnId: string | undefined, operation: () => Promise<void>): Promise<void> {
    if (turnId && ![...this.contexts].some(context => context.turnId === turnId)) return;
    if (turnId) { for (const context of this.contexts) if (context.turnId === turnId) context.closed = true; }
    else this.abort();
    if (turnId && this.active?.turnId !== turnId) return;
    const draining = operation();
    this.tail = Promise.allSettled([this.tail, draining]).then(() => {});
    await draining;
  }
}

export interface PromptEventDrainOptions {
  /** Whole-drain deadline (TURN_RUNTIME.drainDeadlineMs by default). */
  deadlineMs?: number;
  /** Injectable timer — tests pass a short real timer instead of the 10s default. */
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

/** Pi 0.73.1 has no public event-queue drain. Its prompt()/abort() await core
 * generation, while AgentSession asynchronously dispatches/persists its events.
 * Keep this pinned private compatibility boundary narrow and fail closed when
 * an SDK upgrade changes it. Construct before prompting; call once in the
 * original turn's finally.
 *
 * POO-479 unit 3: the drain waits ONLY for the SDK event queue to become
 * stable — the bounded FIFO guarantee that prompt() may return before the
 * queued terminal events dispatch (pinned by prompt-turn-sdk-lifecycle.test
 * .ts). It no longer waits for engine-scheduled continuations: POO-479 unit 2
 * pinned engine autonomy OFF (retry-policy.ts pins getCompactionSettings
 * .enabled=false), so the SDK can no longer schedule its own compact→continue
 * turns whose events would arrive inside the compaction→100ms-timer gap the
 * old continuation/retry flags and guardedContinue watched. A drain that
 * stalls (SDK hang) now ends at the deadline instead of holding the turn's
 * FIFO slot forever (the old wake was unbounded). */
export function createPiPromptEventDrain(
  session: Pick<AgentSession, 'agent' | 'subscribe' | 'clearQueue' | 'abortCompaction'>,
  options: PromptEventDrainOptions = {},
): () => Promise<void> {
  const queue = (): PromiseLike<unknown> => {
    const value = (session as unknown as { _agentEventQueue?: PromiseLike<unknown> })._agentEventQueue;
    if (!value || typeof value.then !== 'function') throw new Error('Pinned Pi SDK event queue is unavailable');
    return value;
  };
  queue();
  const setTimeoutFn = options.setTimeout ?? setTimeout;
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout;
  return async () => {
    let deadlineHit = false;
    let wakeDeadline: (() => void) | undefined;
    const deadlineGate = new Promise<void>(resolve => { wakeDeadline = resolve; });
    const deadlineHandle = setTimeoutFn(() => { deadlineHit = true; wakeDeadline?.(); }, options.deadlineMs ?? resolveTurnRuntimeParams().drainDeadlineMs);
    try {
      for (;;) {
        const pending = queue();
        await Promise.race([pending, deadlineGate]);
        await Promise.race([session.agent.waitForIdle(), deadlineGate]);
        if (deadlineHit) return;
        // Events or new agent runs can enqueue during either await. A single
        // snapshot (or the first agent_end) is not the producer's final drain.
        if (pending !== queue()) continue;
        return;
      }
    } finally {
      clearTimeoutFn(deadlineHandle);
    }
  };
}
