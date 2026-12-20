/**
 * POO-436 thinking-content guards.
 *
 * Two independent tripwires, both required by the accepted plan:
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
import { convertMessages } from '@mariozechner/pi-ai/openai-completions';
import type { Context, Model, OpenAICompletionsCompat } from '@mariozechner/pi-ai';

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

    it('thinking_delta and thinking_end alone produce zero events', () => {
      const deltas = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', delta: SECRET },
      } as any));
      // thinking_end without a prior start: still nothing (no stretch open).
      const ends = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end', content: SECRET },
      } as any));

      expect(deltas).toHaveLength(0);
      expect(ends).toHaveLength(0);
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

    // Full resolved compat (all fields required except cacheControlFormat).
    const compat: OpenAICompletionsCompat & Record<string, never> = {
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
      supportsStrictMode: true,
      supportsLongCacheRetention: true,
    } as never;

    function convert(history: Context['messages']): any[] {
      const context: Context = { messages: history };
      // The resolved compat type is not exported; the parameter type keeps
      // the cast honest — a signature change fails the typecheck.
      return convertMessages(model, context, compat as Parameters<typeof convertMessages>[2]) as any[];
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
    // ONLY a thinking block (no text, no tool calls) is dropped entirely by
    // openai-completions' convertMessages. Real Pi streams always pair the
    // thinking block with following text or tool calls, so the carry-back
    // contract above covers the shapes that occur.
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
});
