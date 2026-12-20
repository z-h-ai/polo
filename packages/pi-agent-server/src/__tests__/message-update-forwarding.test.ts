import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripMessageSnapshot } from '../event-forwarding.ts'

// session-server.ts runs main() at module load and cannot be imported
// (same constraint as active-session-tools.test.ts) — the wiring is
// asserted structurally against the source; the strip itself behaviorally.
const SESSION_SERVER_SOURCE = readFileSync(join(import.meta.dir, '..', 'session-server.ts'), 'utf-8')

// The shape the Pi agent loop emits (pi-agent-core agent-loop.js):
// { type: 'message_update', assistantMessageEvent, message: {...partialMessage} }.
function messageUpdateEvent(delta: string, snapshotText: string): Record<string, unknown> {
  return {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta, contentIndex: 0 },
    message: {
      id: 'msg-1',
      role: 'assistant',
      content: [{ type: 'text', text: snapshotText }],
      stopReason: null,
      usage: { input: 10, output: snapshotText.length, costUSD: 0.0001 },
    },
  }
}

describe('POO-439 message_update forwarding without the full-message snapshot', () => {
  it('strips the message snapshot but keeps type and assistantMessageEvent', () => {
    const event = messageUpdateEvent('Hello', 'Hello')
    const forwarded = stripMessageSnapshot(event)

    expect(Object.prototype.hasOwnProperty.call(forwarded, 'message')).toBe(false)
    expect(forwarded.type).toBe('message_update')
    expect(forwarded.assistantMessageEvent).toEqual({ type: 'text_delta', delta: 'Hello', contentIndex: 0 })
  })

  it('the wire payload of a long reply no longer grows with the accumulated text', () => {
    // Long reply: each delta re-shipped the ENTIRE accumulated text as the
    // message snapshot; after the strip the payload carries only the delta.
    const accumulated = 'x'.repeat(20000)
    const raw = messageUpdateEvent(' more', accumulated)
    const forwarded = stripMessageSnapshot(raw)

    const rawWire = JSON.stringify(raw)
    const strippedWire = JSON.stringify(forwarded)
    expect(strippedWire.length).toBeLessThan(500)
    expect(strippedWire.length).toBeLessThan(rawWire.length / 10)
    expect(strippedWire).not.toContain('"message"')
    expect(strippedWire).toContain('"text_delta"')
    expect(strippedWire).toContain('" more"')
  })

  it('leaves non-message_update events untouched (message_end keeps its message)', () => {
    // message_end's `message` IS a real consumer field (adapter + renderer
    // finalize the assistant message from it) — it must not be stripped.
    const messageEnd = {
      type: 'message_end',
      message: { id: 'msg-1', role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] },
    }
    expect(stripMessageSnapshot(messageEnd)).toBe(messageEnd)
    expect((stripMessageSnapshot(messageEnd) as { message?: unknown }).message).toBeDefined()
  })

  it('session-server wiring: handleSessionEvent strips before forwarding', () => {
    expect(SESSION_SERVER_SOURCE).toContain('stripMessageSnapshot(event as Record<string, unknown>)')
    // The strip must sit in the forwarding path (handleSessionEvent), before
    // the single `send({ type: 'event', ... })` fan-out.
    const wiring = /if \(event\.type === 'message_update'\) \{\s*\n\s*forwardedEvent = stripMessageSnapshot\(event as Record<string, unknown>\) as unknown as OutboundAgentEvent;/
    expect(wiring.test(SESSION_SERVER_SOURCE)).toBe(true)
  })
})
