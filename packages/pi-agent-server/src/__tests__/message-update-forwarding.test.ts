import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripMessageSnapshot } from '../event-forwarding.ts'

// session-server.ts runs main() at module load and cannot be imported
// (same constraint as active-session-tools.test.ts) — the wiring is
// asserted structurally against the source; the strip itself behaviorally.
const SESSION_SERVER_SOURCE = readFileSync(join(import.meta.dir, '..', 'session-server.ts'), 'utf-8')

// The REAL shape the Pi agent loop emits: the top-level `message` snapshot
// (pi-agent-core agent-loop.js) AND `assistantMessageEvent.partial` — every
// pi-ai incremental event carries the whole AssistantMessage built so far
// (pi-ai types). Both grow with the accumulated text.
function messageUpdateEvent(delta: string, snapshotText: string): Record<string, unknown> {
  const partial = {
    id: 'msg-1',
    role: 'assistant',
    api: 'openai-completions',
    content: [{ type: 'text', text: snapshotText }],
    stopReason: null,
    usage: { input: 10, output: snapshotText.length, costUSD: 0.0001 },
  }
  return {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta, contentIndex: 0, partial },
    message: partial,
  }
}

describe('POO-439 message_update forwarding without the full-message snapshots', () => {
  it('strips BOTH the message snapshot and assistantMessageEvent.partial, keeps the change fields', () => {
    const event = messageUpdateEvent('Hello', 'Hello')
    const forwarded = stripMessageSnapshot(event)

    expect(Object.prototype.hasOwnProperty.call(forwarded, 'message')).toBe(false)
    expect(forwarded.type).toBe('message_update')
    expect(forwarded.assistantMessageEvent).toEqual({ type: 'text_delta', delta: 'Hello', contentIndex: 0 })
    expect((forwarded.assistantMessageEvent as Record<string, unknown>).partial).toBeUndefined()
  })

  it('the wire payload of a long reply does not grow with the accumulated text', () => {
    // Long reply: each delta re-shipped the ENTIRE accumulated text TWICE
    // (top-level message + assistantMessageEvent.partial); after the strip
    // the payload carries only the change fields, independent of length.
    const short = stripMessageSnapshot(messageUpdateEvent(' more', 'x'.repeat(100)))
    const long = stripMessageSnapshot(messageUpdateEvent(' more', 'x'.repeat(20000)))

    const shortWire = JSON.stringify(short)
    const longWire = JSON.stringify(long)
    // Identical size regardless of how much text has accumulated — the
    // payload no longer grows with the reply.
    expect(longWire.length).toBe(shortWire.length)
    expect(longWire.length).toBeLessThan(300)
    expect(longWire).not.toContain('"message"')
    expect(longWire).not.toContain('"partial"')
    expect(longWire).toContain('"text_delta"')
    expect(longWire).toContain('" more"')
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

  it('survives events whose assistantMessageEvent carries no partial (defensive)', () => {
    const event = { type: 'message_update', assistantMessageEvent: { type: 'usage_delta', delta: null } }
    const forwarded = stripMessageSnapshot(event)
    expect(forwarded.assistantMessageEvent).toEqual({ type: 'usage_delta', delta: null })
  })

  it('session-server wiring: handleSessionEvent strips before forwarding', () => {
    expect(SESSION_SERVER_SOURCE).toContain('stripMessageSnapshot(event as Record<string, unknown>)')
    // The strip must sit in the forwarding path (handleSessionEvent), before
    // the single `send({ type: 'event', ... })` fan-out.
    const wiring = /if \(event\.type === 'message_update'\) \{\s*\n\s*forwardedEvent = stripMessageSnapshot\(event as Record<string, unknown>\) as unknown as OutboundAgentEvent;/
    expect(wiring.test(SESSION_SERVER_SOURCE)).toBe(true)
  })

  it('text_end events also shed the whole-block content (POO-439 review round 2)', () => {
    const bigContent = 'x'.repeat(6000)
    const forwarded = stripMessageSnapshot({
      type: 'message_update',
      message: { id: 'm2', role: 'assistant', stopReason: null, content: [{ type: 'text', text: bigContent }] },
      assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: bigContent },
    } as never) as { assistantMessageEvent: Record<string, unknown> }
    expect(forwarded.assistantMessageEvent).toEqual({ type: 'text_end', contentIndex: 0 })
  })
})
