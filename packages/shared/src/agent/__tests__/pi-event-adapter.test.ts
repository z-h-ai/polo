/**
 * Tests for PiEventAdapter
 *
 * Tests the Pi SDK AgentEvent / AgentSessionEvent → Polo AIEvent conversion.
 * Each test provides mock Pi SDK event objects and verifies the AgentEvents produced.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiEventAdapter } from '../backend/pi/event-adapter.ts';
import { toolMetadataStore } from '../../interceptor-common.ts';

// Helper: collect all events from a generator
function collect(gen: Generator<any>): any[] {
  return [...gen];
}

describe('PiEventAdapter', () => {
  let adapter: PiEventAdapter;
  let sessionDir: string;

  beforeEach(() => {
    adapter = new PiEventAdapter();
    sessionDir = mkdtempSync(join(tmpdir(), 'pi-adapter-'));
    adapter.setSessionDir(sessionDir);
    toolMetadataStore.setSessionDir(sessionDir);
    adapter.startTurn();
  });

  afterEach(() => {
    toolMetadataStore._clearForTesting();
    rmSync(sessionDir, { recursive: true, force: true });
  });

  // ============================================================
  // Agent lifecycle
  // ============================================================

  describe('agent lifecycle', () => {
    it('should emit nothing for agent_start', () => {
      const events = collect(adapter.adaptEvent({ type: 'agent_start' } as any));
      expect(events).toHaveLength(0);
    });

    it('should emit complete for agent_end', () => {
      const events = collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'complete' });
    });
  });

  // ============================================================
  // Turn lifecycle
  // ============================================================

  describe('turn lifecycle', () => {
    it('should set currentTurnId on turn_start', () => {
      // turn_start is handled internally — emits no events
      const events = collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      expect(events).toHaveLength(0);
    });

    it('should emit nothing on turn_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({ type: 'turn_end' } as any));
      expect(events).toHaveLength(0);
    });

    it('should generate sequential turn IDs across turns', () => {
      // First turn (turnIndex=1 from beforeEach startTurn)
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Hello' },
      } as any));
      expect(events1[0].turnId).toMatch(/^pi-turn-1/);

      // End first turn, start second
      collect(adapter.adaptEvent({ type: 'turn_end' } as any));
      adapter.startTurn();
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'World' },
      } as any));
      expect(events2[0].turnId).toMatch(/^pi-turn-2/);
    });
  });

  // ============================================================
  // Message events — text streaming
  // ============================================================

  describe('message events', () => {
    it('should emit nothing for message_start', () => {
      const events = collect(adapter.adaptEvent({ type: 'message_start' } as any));
      expect(events).toHaveLength(0);
    });

    it('should emit text_delta for message_update with text_delta', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Hello' },
      } as any));

      // The turn's first producing update also carries the one-shot
      // turn_started liveness signal (plan §7 ruling ⑦) ahead of the delta.
      expect(events).toHaveLength(2);
      expect(events[0]).toEqual({ type: 'turn_started' });
      expect(events[1]).toMatchObject({
        type: 'text_delta',
        text: 'Hello',
      });
      expect(events[1].turnId).toMatch(/^pi-turn-1__m0$/);
    });

    it('should skip message_update without text_delta type', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'usage_delta', delta: null },
      } as any));
      // Provider stream activity = the turn started (the one-shot liveness
      // signal), but no text_delta is produced.
      expect(events).toEqual([{ type: 'turn_started' }]);
    });

    it('should skip message_update with empty delta', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: '' },
      } as any));
      expect(events).toEqual([{ type: 'turn_started' }]);
    });

    it('should reuse same sub-turnId for consecutive deltas', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events1 = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Hello' },
      } as any));
      const events2 = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: ' World' },
      } as any));

      // events1 leads with the one-shot turn_started liveness signal.
      expect(events1[1].turnId).toBe(events2[0].turnId);
    });

    it('should emit text_complete for final assistant message_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Hello there' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_complete',
        text: 'Hello there',
        isIntermediate: false,
      });
    });

    it('should attach sdkMessageId from message_end onto the text_complete', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        sdkMessageId: 'msg_pi_abc123',
        message: { role: 'assistant', stopReason: 'stop', content: 'Anchored output', id: 'msg_pi_abc123' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_complete',
        text: 'Anchored output',
        sdkMessageId: 'msg_pi_abc123',
      });
      // sdkTurnAnchor is delivered separately by a follow-up pi_turn_anchor event.
      expect((events[0] as { sdkTurnAnchor?: string }).sdkTurnAnchor).toBeUndefined();
    });

    it('should forward pi_turn_anchor events as Polo AIEvents', () => {
      const events = collect(adapter.adaptEvent({
        type: 'pi_turn_anchor',
        sdkMessageId: 'msg_pi_abc123',
        sdkTurnAnchor: 'entry_abc123',
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        type: 'pi_turn_anchor',
        sdkMessageId: 'msg_pi_abc123',
        sdkTurnAnchor: 'entry_abc123',
      });
    });

    it('should drop pi_turn_anchor events with missing fields', () => {
      // No sdkTurnAnchor — useless to consumers.
      const e1 = collect(adapter.adaptEvent({
        type: 'pi_turn_anchor',
        sdkMessageId: 'msg_pi_abc123',
      } as any));
      expect(e1).toHaveLength(0);
      // No sdkMessageId — cannot correlate.
      const e2 = collect(adapter.adaptEvent({
        type: 'pi_turn_anchor',
        sdkTurnAnchor: 'entry_abc123',
      } as any));
      expect(e2).toHaveLength(0);
    });

    it('should skip non-assistant message_end', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'user', content: 'Hello' },
      } as any));
      expect(events).toHaveLength(0);
    });

    it('should skip toolResult message_end', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'toolResult', content: 'result' },
      } as any));
      expect(events).toHaveLength(0);
    });

    it('should extract text from content array', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [
            { type: 'text', text: 'Part 1' },
            { type: 'text', text: ' Part 2' },
          ],
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].text).toBe('Part 1 Part 2');
    });

    it('should skip message_end with no text content', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'tool_use', id: 'tool1' }],
        },
      } as any));
      expect(events).toHaveLength(0);
    });
  });

  // ============================================================
  // Thinking activity (POO-436) — content-free progress events
  // ============================================================

  describe('thinking activity (POO-436)', () => {
    const SECRET_THINKING = 'CLASSIFIED-THINKING-TEXT';

    it('should emit thinking_activity start on thinking_start', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));

      // The turn's first producing update leads with the one-shot
      // turn_started liveness signal (plan §7 ruling ⑦).
      expect(events).toHaveLength(2);
      expect(events[0]).toEqual({ type: 'turn_started' });
      expect(events[1]).toEqual({
        type: 'thinking_activity',
        phase: 'start',
        turnId: 'pi-turn-1',
      });
    });

    it('should emit NOTHING for thinking_delta and never leak its text', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', delta: SECRET_THINKING },
      } as any));

      expect(events).toHaveLength(0);
    });

    it('should emit exactly one end per stretch on thinking_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      // thinking_end carries the accumulated thinking content — the adapter
      // must close the stretch without forwarding any of it.
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end', content: SECRET_THINKING },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'thinking_activity', phase: 'end' });
      expect(JSON.stringify(events)).not.toContain(SECRET_THINKING);

      // A duplicate thinking_end (provider quirk) must not emit a second end.
      const duplicates = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end', content: SECRET_THINKING },
      } as any));
      expect(duplicates).toHaveLength(0);
    });

    it('should close the stretch on text_start even without thinking_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_start' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'thinking_activity', phase: 'end' });
    });

    it('should close the stretch on a toolcall_delta arriving without a start, and re-open on a later thinking stretch', () => {
      // openai-completions can stream argument deltas without a distinct
      // `toolcall_start` event first (review M1b kept only `toolcall_start`
      // in the condition — this case kills that mutant).
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      const onDelta = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_delta', delta: '{"file_path":' },
      } as any));
      expect(onDelta).toHaveLength(1);
      expect(onDelta[0]).toMatchObject({ type: 'thinking_activity', phase: 'end' });

      // A later thinking stretch (the next assistant message) re-opens and
      // closes on its own end — the boundary is not one-shot.
      const onSecondStart = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      expect(onSecondStart).toHaveLength(1);
      expect(onSecondStart[0]).toMatchObject({ type: 'thinking_activity', phase: 'start' });
      const onSecondEnd = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end' },
      } as any));
      expect(onSecondEnd).toHaveLength(1);
      expect(onSecondEnd[0]).toMatchObject({ type: 'thinking_activity', phase: 'end' });
    });

    it('should close the stretch when tool-call args stream with no text in between', () => {
      // openai-completions shape: thinking flows, then the model goes straight
      // into tool-call argument generation (no `thinking_end`, no `text_start`
      // until the whole stream finishes). The stretch must close on the FIRST
      // toolcall event so the timer stops while the args stream in.
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', delta: SECRET_THINKING },
      } as any));

      const onToolcallStart = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_start' },
      } as any));
      const onToolcallDelta = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_delta', delta: '{"file_path":' },
      } as any));
      const onMessageEnd = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'call_1', name: 'write', arguments: { file_path: '/x.ts' } }],
        },
      } as any));

      // Exactly one end, emitted on the first toolcall event…
      expect(onToolcallStart).toHaveLength(1);
      expect(onToolcallStart[0]).toMatchObject({ type: 'thinking_activity', phase: 'end' });
      // …nothing on the following deltas…
      expect(onToolcallDelta).toHaveLength(0);
      // …and no duplicate end at message_end.
      expect(onMessageEnd.filter(e => e.type === 'thinking_activity')).toHaveLength(0);
      // No thinking text escaped through any of the emitted events.
      expect(JSON.stringify([...onToolcallStart, ...onToolcallDelta, ...onMessageEnd])).not.toContain(SECRET_THINKING);
    });

    it('should close the stretch on message_end with stopReason aborted', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'aborted', content: '' },
      } as any));

      expect(events.some(e => e.type === 'thinking_activity' && e.phase === 'end')).toBe(true);
    });

    it('should close the stretch on message_end with stopReason error', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider blew up' },
      } as any));

      expect(events.some(e => e.type === 'thinking_activity' && e.phase === 'end')).toBe(true);
    });

    it('should close the stretch on agent_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      const events = collect(adapter.adaptEvent({ type: 'agent_end' } as any));

      expect(events.some(e => e.type === 'thinking_activity' && e.phase === 'end')).toBe(true);
    });

    it('should time each stretch on its own within one turn', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const first = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end', content: SECRET_THINKING },
      } as any));
      const second = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      const secondEnd = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_end', content: SECRET_THINKING },
      } as any));

      expect(first).toHaveLength(2);
      expect(first[0]).toEqual({ type: 'turn_started' });
      expect(first[1]).toMatchObject({ type: 'thinking_activity', phase: 'start' });
      expect(second).toHaveLength(1);
      expect(second[0]).toMatchObject({ type: 'thinking_activity', phase: 'start' });
      expect(secondEnd).toHaveLength(1);
      expect(secondEnd[0]).toMatchObject({ type: 'thinking_activity', phase: 'end' });
    });

    it('should emit no events for a thinking stretch closed before a new turn starts', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      // New turn: stale stretch is reset silently (no end emitted into the
      // new turn), and the fresh turn behaves normally.
      adapter.startTurn();
      const events = collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      expect(events).toHaveLength(0);
      const stretch = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      // The fresh turn's first producing update re-arms the one-shot
      // turn_started latch (reset at the turn boundary).
      expect(stretch).toHaveLength(2);
      expect(stretch[0]).toEqual({ type: 'turn_started' });
      expect(stretch[1]).toMatchObject({ type: 'thinking_activity', phase: 'start' });
    });

    it('should never carry a text-bearing field on thinking_activity events', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', delta: SECRET_THINKING },
      } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'aborted', content: '' },
      } as any));

      for (const event of events.filter(e => e.type === 'thinking_activity')) {
        expect(Object.keys(event).sort()).toEqual(['phase', 'turnId', 'type']);
      }
      expect(JSON.stringify(events)).not.toContain(SECRET_THINKING);
    });
  });

  // ============================================================
  // Intermediate vs final text classification
  // ============================================================

  describe('intermediate text classification', () => {
    it('should set isIntermediate: true when stopReason is toolUse', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Let me check that...',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_complete',
        text: 'Let me check that...',
        isIntermediate: true,
      });
    });

    it('should set isIntermediate: false when stopReason is stop', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Here is the final answer.',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'text_complete',
        text: 'Here is the final answer.',
        isIntermediate: false,
      });
    });

    it('should allow multiple intermediate messages in a turn', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // First intermediate message
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Let me read the file...',
        },
      } as any));

      // Simulate tool execution between intermediates
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'tool1',
        toolName: 'read',
        args: { path: '/foo.ts' },
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'tool1',
        result: 'file content',
        isError: false,
      } as any));

      // Second intermediate message
      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Now let me check the tests...',
        },
      } as any));

      expect(events1).toHaveLength(1);
      expect(events1[0].isIntermediate).toBe(true);

      expect(events2).toHaveLength(1);
      expect(events2[0].isIntermediate).toBe(true);
    });

    it('should block duplicate final messages in same turn', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // First final message
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Final answer',
        },
      } as any));

      // Duplicate final message (should be blocked)
      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'Duplicate final',
        },
      } as any));

      expect(events1).toHaveLength(1);
      expect(events2).toHaveLength(0);
    });

    it('should allow final message after tool completion resets state', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // Intermediate message
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'toolUse', content: 'Checking...' },
      } as any));

      // Tool execution
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'tool1',
        toolName: 'read',
        args: {},
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'tool1',
        result: 'output',
        isError: false,
      } as any));

      // Final message after tool — should work because tool_execution_end resets hasEmittedFinalText
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Here is the answer.' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].isIntermediate).toBe(false);
    });
  });

  // ============================================================
  // Sub-turnId isolation
  // ============================================================

  describe('sub-turnId isolation', () => {
    it('should generate unique sub-turnIds for text blocks', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // First text block
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'toolUse', content: 'First' },
      } as any));

      // Tool between text blocks
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 't1',
        toolName: 'read',
        args: {},
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 't1',
        result: 'ok',
        isError: false,
      } as any));

      // Second text block
      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Second' },
      } as any));

      expect(events1[0].turnId).not.toBe(events2[0].turnId);
      expect(events1[0].turnId).toMatch(/^pi-turn-1__m/);
      expect(events2[0].turnId).toMatch(/^pi-turn-1__m/);
    });

    it('should use streaming sub-turnId when deltas preceded text_complete', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // Stream deltas first
      const deltaEvents = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Hello' },
      } as any));

      // Then text_complete
      const completeEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Hello world' },
      } as any));

      // text_complete should reuse the delta's sub-turnId. The delta batch
      // leads with the one-shot turn_started liveness signal (ruling ⑦).
      expect(completeEvents[0].turnId).toBe(deltaEvents[1].turnId);
    });

    it('should reset sub-turnId counter across turns', () => {
      // First turn
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events1 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Turn 1' },
      } as any));

      // End turn, start new one
      collect(adapter.adaptEvent({ type: 'turn_end' } as any));
      adapter.startTurn();
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events2 = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Turn 2' },
      } as any));

      // Sub-turn counter resets: both should end with m0
      expect(events1[0].turnId).toBe('pi-turn-1__m0');
      expect(events2[0].turnId).toBe('pi-turn-2__m0');
    });
  });

  // ============================================================
  // Error surfacing
  // ============================================================

  describe('error surfacing', () => {
    it('should emit plain error for unclassified error messages', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'Something went wrong internally',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'error',
        message: 'Something went wrong internally',
      });
    });

    it('should emit typed_error for raw HTML proxy pages', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '<html><head><title>400 Bad Request</title></head><body><center><h1>400 Bad Request</h1></center><hr><center>cloudflare</center></body></html>',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect((events[0] as any).error.code).toBe('proxy_error');
      expect((events[0] as any).error.message.toLowerCase()).not.toContain('<html');
    });

    it('should emit typed_error for auth-expiry error messages', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'Provided authentication token is expired. Please try signing in again.',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('expired_oauth_token');
    });

    it('should emit typed_error for 401 unauthorized errors', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '401 Unauthorized',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('invalid_api_key');
    });

    it('should emit typed_error for billing/402 errors', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '402 Payment required',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('billing_error');
    });

    it('should emit typed_error for rate limit errors', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: '429 Too many requests - rate limit exceeded',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('typed_error');
      expect(events[0].error.code).toBe('rate_limited');
    });

    it('should not emit error without errorMessage even if stopReason is error', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          // No errorMessage — fall through to normal text extraction
          content: 'Some partial content',
        },
      } as any));

      // Should emit as text_complete, not error
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('text_complete');
    });
  });

  // ============================================================
  // Tool events
  // ============================================================

  describe('tool events', () => {
    it('should emit tool_start for tool_execution_start', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_123',
        toolName: 'bash',
        args: { command: 'ls -la', description: 'List files' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolName: 'Bash',
        toolUseId: 'call_123',
        input: { command: 'ls -la', description: 'List files' },
        displayName: 'Run Command',
      });
    });

    it('should fallback to args metadata when store has no entry', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_no_store',
        toolName: 'bash',
        args: {
          command: 'npm test',
          _intent: 'Run unit tests',
          _displayName: 'Run Tests',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolName: 'Bash',
        toolUseId: 'call_no_store',
        intent: 'Run unit tests',
        displayName: 'Run Tests',
      });
    });

    it('should preserve edits[] for Pi edit tools while deriving legacy diff fields', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_edit',
        toolName: 'edit',
        args: {
          path: '/src/app.ts',
          edits: [
            { oldText: 'const a = 1', newText: 'const a = 2' },
            { oldText: 'const b = 1', newText: 'const b = 2' },
          ],
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolName: 'Edit',
        toolUseId: 'call_edit',
        input: {
          file_path: '/src/app.ts',
          old_string: 'const a = 1',
          new_string: 'const a = 2',
          edits: [
            { oldText: 'const a = 1', newText: 'const a = 2' },
            { oldText: 'const b = 1', newText: 'const b = 2' },
          ],
        },
      });
    });

    it('should prefer store metadata over args metadata when both exist', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      toolMetadataStore.set('call_store_wins', {
        intent: 'Stored intent',
        displayName: 'Stored name',
        timestamp: Date.now(),
      });

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_store_wins',
        toolName: 'bash',
        args: {
          command: 'npm test',
          _intent: 'Args intent',
          _displayName: 'Args name',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolUseId: 'call_store_wins',
        intent: 'Stored intent',
        displayName: 'Stored name',
      });
    });

    it('should use canonical metadata from event payload', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_canonical',
        toolName: 'bash',
        args: { command: 'npm test' },
        toolMetadata: {
          intent: 'Canonical intent',
          displayName: 'Canonical name',
          source: 'interceptor',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolUseId: 'call_canonical',
        intent: 'Canonical intent',
        displayName: 'Canonical name',
      });
    });

    it('should fallback to base id metadata when toolCallId includes a pipe suffix', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      toolMetadataStore.set('call_base_id', {
        intent: 'Stored base intent',
        displayName: 'Stored base name',
        timestamp: Date.now(),
      });

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_base_id|fc_123',
        toolName: 'bash',
        args: { command: 'npm test' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolUseId: 'call_base_id|fc_123',
        intent: 'Stored base intent',
        displayName: 'Stored base name',
      });
    });

    it('should prefer canonical metadata over store and args', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      toolMetadataStore.set('call_canonical_wins', {
        intent: 'Stored intent',
        displayName: 'Stored name',
        timestamp: Date.now(),
      });

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_canonical_wins',
        toolName: 'bash',
        args: {
          command: 'npm test',
          _intent: 'Args intent',
          _displayName: 'Args name',
        },
        toolMetadata: {
          intent: 'Canonical intent',
          displayName: 'Canonical name',
          source: 'interceptor',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_start',
        toolUseId: 'call_canonical_wins',
        intent: 'Canonical intent',
        displayName: 'Canonical name',
      });
    });

    it('should resolve Pi lowercase tool names to PascalCase', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const toolTests = [
        { piName: 'read', expected: 'Read' },
        { piName: 'write', expected: 'Write' },
        { piName: 'edit', expected: 'Edit' },
        { piName: 'grep', expected: 'Grep' },
        { piName: 'find', expected: 'Find' },
        { piName: 'ls', expected: 'Ls' },
      ];

      for (const { piName, expected } of toolTests) {
        const events = collect(adapter.adaptEvent({
          type: 'tool_execution_start',
          toolCallId: `call_${piName}`,
          toolName: piName,
          args: {},
        } as any));

        expect(events[0].toolName).toBe(expected);
      }
    });

    it('should emit tool_result for tool_execution_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // Start tool first
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'read',
        args: { path: '/foo.ts' },
      } as any));

      // End tool
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: { content: [{ type: 'text', text: 'file contents' }] },
        isError: false,
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'tool_result',
        toolUseId: 'call_1',
        toolName: 'Read',
        result: 'file contents',
        isError: false,
      });
    });

    it('should handle string result in tool_execution_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: {},
      } as any));

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: 'command output',
        isError: false,
      } as any));

      expect(events[0].result).toBe('command output');
    });

    it('should handle error tool results', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: {},
      } as any));

      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: null,
        isError: true,
      } as any));

      expect(events[0]).toMatchObject({
        type: 'tool_result',
        isError: true,
        result: 'Tool execution failed',
      });
    });

    it('should accumulate partial output from tool_execution_update', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: {},
      } as any));

      // Partial updates
      collect(adapter.adaptEvent({
        type: 'tool_execution_update',
        toolCallId: 'call_1',
        partialResult: { content: [{ type: 'text', text: 'line 1\n' }] },
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_update',
        toolCallId: 'call_1',
        partialResult: { content: [{ type: 'text', text: 'line 2\n' }] },
      } as any));

      // End — should use accumulated output
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: 'ignored because accumulated',
        isError: false,
      } as any));

      expect(events[0].result).toBe('line 1\nline 2\n');
    });

    it('should use description as intent for bash tools', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: { command: 'npm test', description: 'Run unit tests' },
      } as any));

      expect(events[0].intent).toBe('Run unit tests');
    });

    it('should classify bash cat commands as Read tool starts', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      const events = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'bash',
        args: { command: 'cat /path/to/file.ts' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].toolName).toBe('Read');
      expect(events[0].displayName).toBe('Read File');
    });

    it('should reset hasEmittedFinalText after tool_execution_end', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // Emit final text
      collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'toolUse', content: 'Checking...' },
      } as any));

      // Tool execution
      collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 't1',
        toolName: 'read',
        args: {},
      } as any));
      collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 't1',
        result: 'ok',
        isError: false,
      } as any));

      // Another text after tool — should succeed
      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: { role: 'assistant', stopReason: 'stop', content: 'Done!' },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0].text).toBe('Done!');
    });
  });

  // ============================================================
  // Session-level events
  // ============================================================

  describe('session events', () => {
    it('should emit status for compaction_start (POO-479: statusType carries the phase)', () => {
      const events = collect(adapter.adaptEvent({
        type: 'compaction_start',
        reason: 'manual', // Polo's chain always compacts explicitly — reason is ignored, statusType is the marker
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'status',
        message: 'Compacting context...',
        statusType: 'compacting',
      });
    });

    it('should emit info for successful compaction_end', () => {
      const events = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: { /* compaction result */ },
        aborted: false,
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'info',
        message: 'Compacted context to fit within limits',
      });
    });

    // POO-479 unit 4 review (P2-3): no user-visible error row — the
    // compaction_failed terminal owns the presentation; internal diag only.
    it('should emit nothing for failed compaction_end', () => {
      const events = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        errorMessage: 'Out of memory',
      } as any));

      expect(events).toHaveLength(0);
    });

    it('should emit nothing for aborted compaction', () => {
      const events = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: true,
      } as any));

      expect(events).toHaveLength(0);
    });

    // POO-479 units 2-3 pinned the engine's autonomy OFF: the SDK can no
    // longer schedule its own compact→continue retries, so auto_retry_* can
    // never arrive (the old "Retrying…"/"Retry failed" UI copy is deleted
    // with the overflow state machine). If one ever DID arrive it would be a
    // pin violation — the adapter's EXPLICIT no-op case (unit 4 review P3)
    // keeps it silent: no event forwarded, no unknown-event warn.
    it('should emit nothing for auto_retry_start (engine autonomy pinned off)', () => {
      const logWarn = spyOn((adapter as unknown as { log: { warn: (message: string, data?: unknown) => void } }).log, 'warn');
      try {
        const events = collect(adapter.adaptEvent({
          type: 'auto_retry_start',
          attempt: 2,
          maxAttempts: 3,
        } as any));

        expect(events).toHaveLength(0);
        expect(logWarn).not.toHaveBeenCalled();
      } finally {
        logWarn.mockRestore();
      }
    });

    it('should emit nothing for auto_retry_end (engine autonomy pinned off)', () => {
      const logWarn = spyOn((adapter as unknown as { log: { warn: (message: string, data?: unknown) => void } }).log, 'warn');
      try {
        const events = collect(adapter.adaptEvent({
          type: 'auto_retry_end',
          success: false,
          finalError: 'Max retries exceeded',
        } as any));

        expect(events).toHaveLength(0);
        expect(logWarn).not.toHaveBeenCalled();
      } finally {
        logWarn.mockRestore();
      }
    });

    it('should emit nothing for queue_update', () => {
      const events = collect(adapter.adaptEvent({
        type: 'queue_update',
        steering: ['Focus on tests'],
        followUp: ['Then summarize the diff'],
      } as any));

      expect(events).toHaveLength(0);
    });
  });

  // ============================================================
  // Full multi-turn flow
  // ============================================================

  describe('full multi-turn flow', () => {
    it('should handle intermediate → tool → final message flow', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      // 1. Intermediate commentary
      const intermediateEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: 'Let me check the file...',
        },
      } as any));

      // 2. Tool execution
      const toolStartEvents = collect(adapter.adaptEvent({
        type: 'tool_execution_start',
        toolCallId: 'call_1',
        toolName: 'read',
        args: { path: '/src/index.ts' },
      } as any));

      const toolEndEvents = collect(adapter.adaptEvent({
        type: 'tool_execution_end',
        toolCallId: 'call_1',
        result: 'file contents here',
        isError: false,
      } as any));

      // 3. Final response
      const finalEvents = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: 'The file contains your code.',
        },
      } as any));

      // Verify complete flow
      expect(intermediateEvents[0]).toMatchObject({
        type: 'text_complete',
        isIntermediate: true,
        text: 'Let me check the file...',
      });
      expect(toolStartEvents[0]).toMatchObject({
        type: 'tool_start',
        toolName: 'Read',
      });
      expect(toolEndEvents[0]).toMatchObject({
        type: 'tool_result',
        toolName: 'Read',
      });
      expect(finalEvents[0]).toMatchObject({
        type: 'text_complete',
        isIntermediate: false,
        text: 'The file contains your code.',
      });

      // All events should have pi-turn-1 prefix
      expect(intermediateEvents[0].turnId).toMatch(/^pi-turn-1/);
      expect(toolStartEvents[0].turnId).toMatch(/^pi-turn-1/);
      expect(finalEvents[0].turnId).toMatch(/^pi-turn-1/);
    });
  });

  // ============================================================
  // POO-479 unit 4 — the worker turn contract
  // ============================================================
  //
  // The main-process overflow-recovery state machine and its three fallback
  // timers are DELETED: the worker's turn runtime owns every turn (compaction,
  // recovery, resend decisions) and always releases exactly one
  // polo_turn_end → agent_end pair — the legacy FIFO/setup exits included.
  // The adapter surfaces errors verbatim, maps the worker contract events and
  // never holds the queue open (the queue completes on agent_end).

  describe('turn contract (POO-479 unit 4)', () => {
    const overflowMessage = {
      role: 'assistant',
      stopReason: 'error',
      errorMessage: 'Your input exceeds the context window of this model. Please adjust your input and try again. (context_length_exceeded)',
    };

    it('overflow-shaped error surfaces verbatim — no hold, no interception', () => {
      const errEvents = collect(adapter.adaptEvent({ type: 'message_end', message: overflowMessage } as any));
      expect(errEvents).toHaveLength(1);
      expect(errEvents[0]!.type).toMatch(/^(error|typed_error)$/);
      expect(JSON.stringify(errEvents[0])).toContain('context_length_exceeded');

      // The following agent_end completes normally — nothing is held open.
      const agentEndEvents = collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      expect(agentEndEvents).toMatchObject([{ type: 'complete' }]);
    });

    // POO-479 unit 4 review (P2-3): the failure no longer produces a
    // user-visible error row — the `compaction_failed` terminal (polo_turn_end
    // → turn_outcome) owns the presentation via chat.turnStop.compactionFailed
    // + the resend affordance; the adapter records it internally only.
    it('compaction_end failure yields NO user-visible event (the terminal owns the presentation)', () => {
      const logDebug = spyOn((adapter as unknown as { log: { debug: (message: string, data?: unknown) => void } }).log, 'debug');
      collect(adapter.adaptEvent({ type: 'message_end', message: overflowMessage } as any));

      const failureEvents = collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: null,
        aborted: false,
        errorMessage: 'Out of memory during summary',
      } as any));

      expect(failureEvents).toHaveLength(0);
      // The failure is still recorded internally (diag channel).
      const debugCalls = logDebug.mock.calls.map(call => String(call[0]));
      expect(debugCalls.some(message => message.includes('Context compaction failed') && message.includes('Out of memory during summary'))).toBe(true);
      // The worker's runtime owns the terminal — the queue closes on agent_end.
      const agentEndEvents = collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      expect(agentEndEvents).toMatchObject([{ type: 'complete' }]);
      logDebug.mockRestore();
    });

    it('neutral compaction_end (aborted or silent preparation failure) yields nothing', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));
      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: undefined,
        aborted: true,
      } as any))).toHaveLength(0);
      expect(collect(adapter.adaptEvent({
        type: 'compaction_end',
        result: undefined,
        aborted: false,
        // no errorMessage — SDK's no-model / auth-failure / no-preparation paths
      } as any))).toHaveLength(0);
    });

    it('non-overflow regression: rate-limit error preserves existing behavior', () => {
      collect(adapter.adaptEvent({ type: 'turn_start' } as any));

      const events = collect(adapter.adaptEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'error',
          errorMessage: 'Rate limit exceeded; please try again in 30s',
        },
      } as any));

      expect(events).toHaveLength(1);
      expect(events[0]!.type).toMatch(/^(error|typed_error)$/);

      const agentEndEvents = collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      expect(agentEndEvents).toMatchObject([{ type: 'complete' }]);
    });

    it('polo_turn_status admitted yields nothing (受理 has no visible line and is NOT a start sign)', () => {
      const events = collect(adapter.adaptEvent({ type: 'polo_turn_status', phase: 'admitted' } as any));
      expect(events).toHaveLength(0);
    });

    // POO-479 unit 4 review (plan §7 ruling ⑦): the started phase maps to the
    // NON-UI turn_started liveness event — the SessionManager permanently
    // disarms the no-motion watchdog on it.
    it('polo_turn_status started maps to the turn_started liveness event (no UI event)', () => {
      const events = collect(adapter.adaptEvent({ type: 'polo_turn_status', phase: 'started' } as any));
      expect(events).toEqual([{ type: 'turn_started' }]);
    });

    // Belt-and-suspenders: a turn whose ONLY producing output is tool-call
    // argument streaming yields NO other adapted event — the first
    // message_update must still carry the liveness signal, or a >30s
    // parameter stream would look like a dead turn to the main process.
    it('the first producing message_update re-emits turn_started even when it yields nothing else (toolcall args)', () => {
      const events = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_delta', delta: '{"path": "a' },
      } as any));
      expect(events).toEqual([{ type: 'turn_started' }]);
    });

    it('turn_started is emitted exactly once per turn (worker signal first, output second)', () => {
      const first = collect(adapter.adaptEvent({ type: 'polo_turn_status', phase: 'started' } as any));
      const second = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'hello' },
      } as any));
      expect(first).toEqual([{ type: 'turn_started' }]);
      // The producing event yields its normal payload only — no duplicate signal.
      expect(second.filter(event => event.type === 'turn_started')).toHaveLength(0);
      expect(second).toMatchObject([{ type: 'text_delta', text: 'hello' }]);
    });

    it('belt-and-suspenders fires first when worker output beats the hook, and the later started is absorbed', () => {
      const first = collect(adapter.adaptEvent({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_start' },
      } as any));
      const second = collect(adapter.adaptEvent({ type: 'polo_turn_status', phase: 'started' } as any));
      expect(first).toEqual([
        { type: 'turn_started' },
        { type: 'thinking_activity', phase: 'start', turnId: undefined },
      ]);
      expect(second).toHaveLength(0);
    });

    it('the turn_started latch resets at the turn boundary', () => {
      collect(adapter.adaptEvent({ type: 'polo_turn_status', phase: 'started' } as any));
      collect(adapter.adaptEvent({ type: 'turn_end' } as any));
      adapter.startTurn();
      const nextTurn = collect(adapter.adaptEvent({ type: 'polo_turn_status', phase: 'started' } as any));
      expect(nextTurn).toEqual([{ type: 'turn_started' }]);
    });

    // POO-479 unit 4 review (P3): an outcome outside the plan §3 vocabulary
    // degrades to 'error' — a malformed/newer worker must never read as a
    // completion.
    it('polo_turn_end with an UNKNOWN outcome degrades to the error terminal', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_turn_end',
        outcome: 'someone_added_a_new_outcome',
        auto: {},
        reasons: [],
      } as any));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: 'turn_outcome', outcome: 'error' });
    });

    it('polo_turn_status continuing maps to the continuing status', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_turn_status',
        phase: 'continuing',
        reason: 'output_limit_text',
        attempt: 1,
      } as any));
      expect(events).toMatchObject([
        { type: 'status', message: 'Continuing where it left off...', statusType: 'continuing' },
      ]);
    });

    it('polo_turn_end maps to turn_outcome with counters and reasons', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_turn_end',
        outcome: 'incomplete',
        auto: { continuations: 2, limitDowngrades: 1, compactions: 1 },
        reasons: ['output_limit_text', 'compaction_failed_presend'],
      } as any));
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        type: 'turn_outcome',
        outcome: 'incomplete',
        auto: {
          continuations: 2,
          thinkingRetries: 0,
          emptyRetries: 0,
          toolBlocks: 0,
          limitDowngrades: 1,
          overflowResends: 0,
          compactions: 1,
          segments: 0,
          planNudges: 0,
        },
        reasons: ['output_limit_text', 'compaction_failed_presend'],
      });
    });

    it('polo_turn_end without fields falls back to the error terminal with zero counters', () => {
      const events = collect(adapter.adaptEvent({ type: 'polo_turn_end' } as any));
      expect(events).toEqual([{
        type: 'turn_outcome',
        outcome: 'error',
        auto: {
          continuations: 0,
          thinkingRetries: 0,
          emptyRetries: 0,
          toolBlocks: 0,
          limitDowngrades: 0,
          overflowResends: 0,
          compactions: 0,
          segments: 0,
          planNudges: 0,
        },
        reasons: [],
      }]);
    });

    it('the worker order contract holds through the adapter: polo_turn_end → agent_end → complete', () => {
      const endEvents = collect(adapter.adaptEvent({
        type: 'polo_turn_end',
        outcome: 'error',
        reasons: ['prompt_turn_rejected'],
      } as any));
      const agentEndEvents = collect(adapter.adaptEvent({ type: 'agent_end' } as any));
      expect(endEvents).toHaveLength(1);
      expect(agentEndEvents).toMatchObject([{ type: 'complete' }]);
    });

    it('polo_turn_* events never hit the unknown-event warn', () => {
      const logWarn = spyOn((adapter as unknown as { log: { warn: (message: string, data?: unknown) => void } }).log, 'warn');
      try {
        collect(adapter.adaptEvent({ type: 'polo_turn_status', phase: 'admitted' } as any));
        collect(adapter.adaptEvent({ type: 'polo_turn_status', phase: 'continuing' } as any));
        collect(adapter.adaptEvent({ type: 'polo_turn_end', outcome: 'completed' } as any));
        expect(logWarn).not.toHaveBeenCalled();
      } finally {
        logWarn.mockRestore();
      }
    });
  });

  describe('pre-deliver verify wire (POO-534, plan §3.6)', () => {
    it('polo_pre_deliver_verify maps to the internal pre_deliver_verify_request with writtenPaths, replyExcerpt and waitMs', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_pre_deliver_verify',
        requestId: 'turn-1:pre-deliver-1',
        writtenPaths: ['/ws/report.md', '/ws/data.csv'],
        replyExcerpt: 'The held merged reply.',
        waitMs: 300_000,
      } as any));
      expect(events).toEqual([{
        type: 'pre_deliver_verify_request',
        requestId: 'turn-1:pre-deliver-1',
        writtenPaths: ['/ws/report.md', '/ws/data.csv'],
        replyExcerpt: 'The held merged reply.',
        waitMs: 300_000,
      }]);
    });

    it('an old worker without the optional fields maps to a bare request', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_pre_deliver_verify',
        requestId: 'turn-1:pre-deliver-2',
      } as any));
      expect(events).toEqual([{ type: 'pre_deliver_verify_request', requestId: 'turn-1:pre-deliver-2' }]);
    });

    it('a request without a requestId is dropped (same guard as the plan wire)', () => {
      const events = collect(adapter.adaptEvent({ type: 'polo_pre_deliver_verify' } as any));
      expect(events).toEqual([]);
    });

    it('non-positive / non-finite waitMs is dropped from the mapped request', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_pre_deliver_verify',
        requestId: 'turn-1:pre-deliver-3',
        waitMs: -1,
      } as any));
      expect(events).toHaveLength(1);
      expect(events[0]).not.toHaveProperty('waitMs');
    });
  });

  describe('plan verification wire (POO-481 U5 review 必修2)', () => {
    it('polo_plan_verify maps to the internal plan_verify_request WITH the reply excerpt', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_plan_verify',
        requestId: 'turn-1:plan-verify-1',
        replyExcerpt: 'The held merged reply, first 2000 chars.',
      } as any));
      expect(events).toEqual([{
        type: 'plan_verify_request',
        requestId: 'turn-1:plan-verify-1',
        replyExcerpt: 'The held merged reply, first 2000 chars.',
      }]);
    });

    it('an old worker without replyExcerpt maps to a request WITHOUT the field (optional, never fabricated)', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_plan_verify',
        requestId: 'turn-1:plan-verify-2',
      } as any));
      expect(events).toEqual([{ type: 'plan_verify_request', requestId: 'turn-1:plan-verify-2' }]);
      expect(events[0]).not.toHaveProperty('replyExcerpt');
    });

    it('an empty-string excerpt is dropped (the material treats it as missing, not as "(empty)")', () => {
      const events = collect(adapter.adaptEvent({
        type: 'polo_plan_verify',
        requestId: 'turn-1:plan-verify-3',
        replyExcerpt: '',
      } as any));
      expect(events).toEqual([{ type: 'plan_verify_request', requestId: 'turn-1:plan-verify-3' }]);
      expect(events[0]).not.toHaveProperty('replyExcerpt');
    });

    it('a snapshot-less envelope is still dropped like the plan_update guard', () => {
      expect(collect(adapter.adaptEvent({ type: 'polo_plan_verify' } as any))).toHaveLength(0);
    });
  });
});

// ---------------------------------------------------------------------------
// POO-534/POO-536 契约修补: `kind` is the main-process-written SYNTHETIC
// parent-entry marker (toolInput.kind = 'pre_deliver_check' → the「核对」
// badge). A model-sourced (or injected) delegate call carrying `kind` must
// NOT paint the 核对 badge (W4: 没核对时不提) — the Pi record path strips it;
// the main process writes its own synthetic entries directly (never through
// this adapter), so genuine checks keep their marker.
// ---------------------------------------------------------------------------

describe('delegate `kind` sanitization on the Pi record path (POO-534/POO-536)', () => {
  function makeAdapter() {
    const Ctor = PiEventAdapter as unknown as new (config: Record<string, unknown>) => {
      adaptEvent: (event: unknown) => Generator<{ type: string; toolName?: string; input?: Record<string, unknown> }>
    }
    return new Ctor({
      miniModel: 'mini-x',
      getCanonicalTurnId: () => 'turn-1',
    })
  }

  function collectStart(toolName: string, args: Record<string, unknown>): { toolName?: string; input?: Record<string, unknown> } {
    const adapter = makeAdapter()
    let start: { toolName?: string; input?: Record<string, unknown> } | undefined
    for (const event of adapter.adaptEvent({
      type: 'tool_execution_start',
      toolCallId: 'tool-del-1',
      toolName,
      args,
    })) {
      if (event.type === 'tool_start') start = event
    }
    return start ?? {}
  }

  it('a model-sourced delegate call with kind:"pre_deliver_check" records WITHOUT kind', () => {
    const start = collectStart('delegate', { title: '逐份读', task: 't', tier: 'runner', kind: 'pre_deliver_check' })
    expect(start.toolName).toBe('delegate')
    expect(start.input?.kind).toBeUndefined()
    expect(start.input).toEqual({ title: '逐份读', task: 't', tier: 'runner' })
  })

  it('the mcp__session__delegate spelling is sanitized too', () => {
    const start = collectStart('mcp__session__delegate', { title: 'x', kind: 'pre_deliver_check' })
    expect(start.input?.kind).toBeUndefined()
  })

  it('OTHER tools keep their `kind` input (the strip is delegate-scoped)', () => {
    const start = collectStart('render_ui', { kind: 'chart', data: {} })
    expect(start.input?.kind).toBe('chart')
  })
})
