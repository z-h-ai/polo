/**
 * POO-436 thinking-content guards.
 *
 * Three guard sections (the plan's two tripwires plus the round-2
 * normalization section):
 *
 * 1. The Pi event adapter NEVER yields an event carrying thinking text —
 *    `thinking_delta` / `thinking_end` payloads must die inside the adapter.
 *    Thinking content must not reach the renderer, the diagnostics log or
 *    Polo's session.jsonl.
 *
 * 2. pi-ai's `convertMessages` contract: a history entry with thinking
 *    blocks converts to an assistant message that carries the reasoning
 *    back to the model (`reasoning_content` for openai-completions
 *    endpoints). A dependency upgrade that silently drops the carry-back
 *    turns this file red (answer-quality regression, THP-04).
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiEventAdapter } from '../backend/pi/event-adapter.ts';
import { toolMetadataStore } from '../../interceptor-common.ts';
// Deep import is intentional: `convertMessages` is not re-exported from the
// pi-ai index. If the export path moves, THIS test failing is the signal to
// re-check the carry-back behavior, not to drop the guard.
import { convertMessages, streamOpenAICompletions } from '@mariozechner/pi-ai/openai-completions';
import type { AssistantMessage, Context, Model, OpenAICompletionsCompat } from '@mariozechner/pi-ai';

const SECRET = 'CLASSIFIED-REASONING-do-not-show-42';

function collect(gen: Generator<any>): any[] {
  return [...gen];
}

/** A realistic assistant streaming stretch that carries thinking content. */
function feedThinkingStream(adapter: PiEventAdapter): any[] {
  const events: any[] = [];
  const push = (event: unknown) => events.push(...collect(adapter.adaptEvent(event as any)));
  push({ type: 'turn_start' });
  push({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_start' },
  });
  push({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: `${SECRET} step one` },
  });
  push({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: SECRET },
  });
  push({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_end', content: `${SECRET} step one ${SECRET}` },
  });
  push({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_start' },
  });
  push({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'The answer.' },
  });
  push({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'stop', content: 'The answer.' },
  });
  push({ type: 'agent_end' });
  return events;
}

describe('thinking content guard (POO-436)', () => {
  let adapter: PiEventAdapter;
  let sessionDir: string;

  beforeEach(() => {
    adapter = new PiEventAdapter();
    sessionDir = mkdtempSync(join(tmpdir(), 'thinking-guard-'));
    adapter.setSessionDir(sessionDir);
    toolMetadataStore.setSessionDir(sessionDir);
    adapter.startTurn();
  });

  afterEach(() => {
    toolMetadataStore._clearForTesting();
    rmSync(sessionDir, { recursive: true, force: true });
  });

  const model: Model<'openai-completions'> = {
    id: 'guard-model',
    name: 'Guard Model',
    api: 'openai-completions',
    provider: 'polo-guard',
    baseUrl: 'https://guard.invalid/v1',
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131_072,
    maxTokens: 8_192,
  };

  // POO-436 (review): the resolved compat type pi-ai passes to
  // `convertMessages` is not exported, so mirror it structurally from the
  // real family config (`Omit<Required<...>>` of `OpenAICompletionsCompat`,
  // minus the one field pi-ai itself keeps optional). The literal below is
  // therefore fully type-checked — a pi-ai rename, new required field or
  // type change now fails the typecheck instead of silently passing.
  type ResolvedOpenAICompletionsCompat = Omit<
    Required<OpenAICompletionsCompat>,
    'cacheControlFormat'
  > & { cacheControlFormat?: OpenAICompletionsCompat['cacheControlFormat'] };

  const compat: ResolvedOpenAICompletionsCompat = {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsReasoningEffort: true,
    supportsUsageInStreaming: true,
    maxTokensField: 'max_tokens',
    requiresToolResultName: false,
    requiresAssistantAfterToolResult: false,
    // Thinking travels as reasoning_content, NOT as text blocks — this is
    // the branch the carry-back depends on.
    requiresThinkingAsText: false,
    requiresReasoningContentOnAssistantMessages: false,
    thinkingFormat: 'openai',
    openRouterRouting: {},
    vercelGatewayRouting: {},
    zaiToolStream: false,
    supportsStrictMode: true,
    sendSessionAffinityHeaders: false,
    supportsLongCacheRetention: true,
  };

  describe('adapter never leaks thinking text', () => {
    it('emits only content-free progress events for a full thinking stream', () => {
      const events = feedThinkingStream(adapter);

      // The stream produced its progress signals…
      expect(events.filter(e => e.type === 'thinking_activity' && e.phase === 'start')).toHaveLength(1);
      expect(events.filter(e => e.type === 'thinking_activity' && e.phase === 'end')).toHaveLength(1);
      // …and text events only ever carry the visible answer.
      expect(events.filter(e => e.type === 'text_delta').every(e => e.text === 'The answer.')).toBe(true);
    });

    it('no emitted event contains ANY thinking payload', () => {
      const events = feedThinkingStream(adapter);
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain('CLASSIFIED-REASONING');
    });

    it('thinking_delta and thinking_end alone produce zero thinking-bearing events', () => {
      const deltas = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', delta: SECRET },
      } as any));
      // thinking_end without a prior start: still no stretch events.
      const ends = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end', content: SECRET },
      } as any));

      // The turn's FIRST producing update carries the one-shot turn_started
      // liveness signal (POO-479 review, ruling ⑦) — no thinking content may
      // ride it or anything else.
      expect(deltas.filter(e => e.type !== 'turn_started')).toHaveLength(0);
      expect(ends).toHaveLength(0);
      expect(JSON.stringify([...deltas, ...ends])).not.toContain(SECRET);
    });

    it('thinking_activity events are content-free by shape', () => {
      const events = feedThinkingStream(adapter);
      for (const event of events.filter(e => e.type === 'thinking_activity')) {
        expect(Object.keys(event).sort()).toEqual(['phase', 'turnId', 'type']);
        expect(event.phase === 'start' || event.phase === 'end').toBe(true);
      }
    });
  });

  describe('pi-ai convertMessages carry-back contract', () => {
    function convert(history: Context['messages']): any[] {
      const context: Context = { messages: history };
      return convertMessages(model, context, compat) as any[];
    }

    it('assistant history with thinking blocks converts to reasoning_content on the wire', () => {
      const now = Date.now();
      const output = convert([
        { role: 'user', content: 'Think about this.', timestamp: now },
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'polo-guard',
          model: 'guard-model',
          stopReason: 'stop',
          timestamp: now,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [
            { type: 'thinking', thinking: SECRET, thinkingSignature: 'reasoning_content' },
            { type: 'text', text: 'The answer.' },
          ],
        },
      ]);

      const assistant = output.filter((m: any) => m.role === 'assistant');
      expect(assistant).toHaveLength(1);
      expect(assistant[0].reasoning_content).toBe(SECRET);
      expect(assistant[0].content).toBe('The answer.');
    });

    it('multiple thinking blocks join into one reasoning_content', () => {
      const now = Date.now();
      const output = convert([
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'polo-guard',
          model: 'guard-model',
          stopReason: 'stop',
          timestamp: now,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [
            { type: 'thinking', thinking: `${SECRET} part-A`, thinkingSignature: 'reasoning_content' },
            { type: 'thinking', thinking: `${SECRET} part-B`, thinkingSignature: 'reasoning_content' },
            { type: 'text', text: 'The answer.' },
          ],
        },
      ]);

      const assistant = output.filter((m: any) => m.role === 'assistant');
      expect(assistant).toHaveLength(1);
      expect(assistant[0].reasoning_content).toBe(`${SECRET} part-A\n${SECRET} part-B`);
      expect(assistant[0].content).toBe('The answer.');
    });

    // Observed pi-ai behavior, pinned as context: an assistant message with
    // ONLY a thinking block (no text, no tool calls) is dropped ENTIRELY by
    // openai-completions' convertMessages. Such messages do occur in real
    // streams — the user pressing Stop mid-thinking, a provider error, or a
    // truncated response all end the turn before any text or tool call
    // starts. The wholesale drop is harmless: there is no answer to carry
    // back, and pi-ai resurrects no partial thinking content on the wire.
    it('thinking-only assistant history without text or tool calls is skipped by pi-ai', () => {
      const now = Date.now();
      const output = convert([
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'polo-guard',
          model: 'guard-model',
          stopReason: 'stop',
          timestamp: now,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [
            { type: 'thinking', thinking: SECRET, thinkingSignature: 'reasoning_content' },
          ],
        },
      ]);

      const assistant = output.filter((m: any) => m.role === 'assistant');
      expect(assistant).toHaveLength(0);
    });
  });

  // POO-436 (review): the convertMessages contract above is only half of the
  // carry-back. The STREAM side must stamp `thinkingSignature` onto the
  // thinking block it builds (openai-completions uses the reasoning field
  // name, e.g. 'reasoning_content') — convertMessages keys on that signature
  // when re-addressing the reasoning. If a pi-ai upgrade stops stamping, the
  // carry-back dies silently while the contract tests above stay green (they
  // construct the block by hand). This drives the REAL stream() with a
  // mocked fetch (no network) so that regression turns red here.
  describe('pi-ai stream stamps thinkingSignature for carry-back', () => {
    const PRISTINE_FETCH = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = PRISTINE_FETCH;
    });

    it('a real stream() run stamps thinkingSignature onto its thinking block', async () => {
      const chunks = [
        { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'guard-model', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: SECRET }, finish_reason: null }] },
        { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'guard-model', choices: [{ index: 0, delta: { content: 'The answer.' }, finish_reason: null }] },
        { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'guard-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      const sse = [...chunks.map(chunk => `data: ${JSON.stringify(chunk)}`), 'data: [DONE]', ''].join('\n\n');
      globalThis.fetch = (async () => new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch;

      const stream = streamOpenAICompletions(
        model,
        { messages: [{ role: 'user', content: 'Think about this.', timestamp: Date.now() }] },
        { apiKey: 'test-key' },
      );
      const final: AssistantMessage = await stream.result();

      const thinkingBlocks = final.content.filter(b => b.type === 'thinking') as Array<{ thinking: string; thinkingSignature?: string }>;
      expect(thinkingBlocks).toHaveLength(1);
      const thinkingBlock = thinkingBlocks[0]!;
      expect(thinkingBlock.thinking).toBe(SECRET);
      // The linchpin: without this tag convertMessages (contract above)
      // drops the reasoning on the wire.
      expect(thinkingBlock.thinkingSignature).toBe('reasoning_content');

      // Round-trip: the message the stream produced carries its reasoning
      // back through convertMessages, exactly as replayed history would.
      const wire = convertMessages(model, { messages: [final] }, compat) as any[];
      const assistant = wire.filter((m: any) => m.role === 'assistant');
      expect(assistant).toHaveLength(1);
      expect(assistant[0].reasoning_content).toBe(SECRET);
      expect(assistant[0].content).toBe('The answer.');
    });
  });
});
