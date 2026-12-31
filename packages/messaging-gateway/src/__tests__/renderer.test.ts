/**
 * Renderer tests — covers the three response modes.
 *
 *   - `streaming`: legacy behaviour, each text_complete finalises its own
 *     message; backwards-compatibility target.
 *   - `progress`: new default; single evolving message per run, intermediate
 *     text dropped, tool status reflected in-place.
 *   - `final_only`: silent until `complete`; single send with accumulated
 *     final text, no send if buffer is empty.
 *
 * Permissions and errors are mode-agnostic and tested separately.
 */

import { describe, expect, it, beforeEach } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { Renderer, type SessionEvent } from '../renderer'
import {
  DEFAULT_BINDING_CONFIG,
  type AdapterCapabilities,
  type ChannelBinding,
  type PlatformAdapter,
  type SentMessage,
  type BindingConfig,
  type ResponseMode,
} from '../types'

// ---------------------------------------------------------------------------
// Fake adapter
// ---------------------------------------------------------------------------

interface Call {
  kind: 'sendText' | 'editMessage' | 'sendButtons' | 'sendTyping'
  channelId: string
  messageId?: string
  text?: string
}

function makeAdapter(
  capabilities: Partial<AdapterCapabilities> = {},
): PlatformAdapter & { calls: Call[] } {
  const calls: Call[] = []
  let nextId = 1

  const caps: AdapterCapabilities = {
    messageEditing: true,
    inlineButtons: true,
    maxButtons: 3,
    maxMessageLength: 4096,
    markdown: 'v2',
    webhookSupport: false,
    ...capabilities,
  }

  const adapter: PlatformAdapter & { calls: Call[] } = {
    platform: 'telegram',
    capabilities: caps,
    calls,
    async initialize() {},
    async destroy() {},
    isConnected() {
      return true
    },
    onMessage() {},
    onButtonPress() {},
    async sendText(channelId: string, text: string): Promise<SentMessage> {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendText', channelId, text, messageId })
      return { platform: 'telegram', channelId, messageId }
    },
    async editMessage(channelId: string, messageId: string, text: string): Promise<void> {
      calls.push({ kind: 'editMessage', channelId, messageId, text })
    },
    async sendButtons(channelId: string, text: string): Promise<SentMessage> {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendButtons', channelId, text, messageId })
      return { platform: 'telegram', channelId, messageId }
    },
    async sendTyping(channelId: string): Promise<void> {
      calls.push({ kind: 'sendTyping', channelId })
    },
    async sendFile(channelId: string): Promise<SentMessage> {
      const messageId = String(nextId++)
      return { platform: 'telegram', channelId, messageId }
    },
  }

  return adapter
}

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function makeBinding(overrides: Partial<BindingConfig> = {}): ChannelBinding {
  return {
    id: 'bind-1',
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    platform: 'telegram',
    channelId: 'chan-1',
    enabled: true,
    createdAt: Date.now(),
    config: { ...DEFAULT_BINDING_CONFIG, ...overrides },
  }
}

async function play(
  renderer: Renderer,
  binding: ChannelBinding,
  adapter: PlatformAdapter,
  events: SessionEvent[],
): Promise<void> {
  for (const ev of events) {
    await renderer.handle(ev, binding, adapter)
  }
}

const ev = {
  delta: (s: string): SessionEvent => ({ type: 'text_delta', sessionId: 's', delta: s }),
  intermediate: (text: string): SessionEvent => ({
    type: 'text_complete',
    sessionId: 's',
    text,
    isIntermediate: true,
  }),
  final: (text: string): SessionEvent => ({
    type: 'text_complete',
    sessionId: 's',
    text,
    isIntermediate: false,
  }),
  // text_complete without an explicit isIntermediate flag — simulates
  // backends that don't set the field (older events or non-Claude agents).
  completeText: (text: string): SessionEvent => ({
    type: 'text_complete',
    sessionId: 's',
    text,
  }),
  toolStart: (displayName?: string): SessionEvent => ({
    type: 'tool_start',
    sessionId: 's',
    toolName: 'read',
    toolUseId: 'u1',
    toolInput: {},
    toolDisplayName: displayName,
  }),
  toolResult: (): SessionEvent => ({
    type: 'tool_result',
    sessionId: 's',
    toolUseId: 'u1',
    toolName: 'read',
    result: 'ok',
  }),
  complete: (): SessionEvent => ({ type: 'complete', sessionId: 's' }),
}

// ---------------------------------------------------------------------------
// progress mode (default)
// ---------------------------------------------------------------------------

describe('Renderer — progress mode (default)', () => {
  let renderer: Renderer
  beforeEach(() => {
    renderer = new Renderer()
  })

  // POO-565 review P2-8 (Plan §6 事件兼容): a NEWER main process may emit
  // plan_* event types this gateway build does not know (U7/U8 additions).
  // They must fall through every switch without throwing and without sending
  // anything to the channel.
  it('unknown plan_* events are swallowed: no throw, no sends, no state churn', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding() // default = progress
    const unknownEvents = [
      { type: 'plan_mode_unsupported', sessionId: 'sess-1', reason: 'backend_unsupported' },
      { type: 'plan_mode_request', sessionId: 'sess-1', request: { requestId: 'r1', reason: 'multi-step change' } },
      { type: 'plan_mode_request_resolved', sessionId: 'sess-1', requestId: 'r1', action: 'enter' },
    ]
    for (const unknown of unknownEvents) {
      await renderer.handle(unknown as unknown as SessionEvent, binding, adapter)
    }
    expect(adapter.calls).toHaveLength(0)
  })

  it('happy path: tool run → evolving bubble → final text edit', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding() // default = progress
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('The answer is 42.'),
      ev.complete(),
    ])

    // Exactly one send (the initial bubble) + edits for status transitions + final.
    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('🔧 Read…')

    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    // tool_result → '💭 thinking…', then complete → final text.
    expect(edits.map((e) => e.text)).toEqual(['💭 thinking…', 'The answer is 42.'])
  })

  it('text-only run: one send + one edit with final', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.delta('hello '),
      ev.delta('world'),
      ev.final('hello world'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('💭 thinking…')
    expect(edits.length).toBe(1)
    expect(edits[0]!.text).toBe('hello world')
  })

  it('drops intermediate text — never appears in any message', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.intermediate('I am thinking about the question'),
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('Final: 42'),
      ev.complete(),
    ])

    const all = adapter.calls
      .filter((c) => c.kind === 'sendText' || c.kind === 'editMessage')
      .map((c) => c.text ?? '')
    expect(all.some((t) => t.includes('I am thinking'))).toBe(false)
    expect(all.some((t) => t.includes('Final: 42'))).toBe(true)
  })

  it('degrades to single send on complete for adapters without edit support', async () => {
    const adapter = makeAdapter({ messageEditing: false })
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('The answer is 42.'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    // Bubble is posted (status only, cannot edit) + one final send via complete.
    expect(edits.length).toBe(0)
    expect(sends.map((s) => s.text)).toEqual(['🔧 Read…', 'The answer is 42.'])
  })

  it('tool-terminated run with no non-intermediate final → falls back to last assistant text', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    // Automation pattern: agent narrates, calls a tool to deliver its result,
    // and never emits a clean non-intermediate final text_complete.
    await play(renderer, binding, adapter, [
      ev.intermediate('Sending the report now.'),
      ev.toolStart('SendTelegram'),
      ev.toolResult(),
      ev.complete(),
    ])

    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    // Must NOT be left frozen on a status label; the last assistant text wins.
    expect(edits.at(-1)!.text).toBe('Sending the report now.')
    expect(edits.some((e) => e.text === '💭 thinking…')).toBe(true)
  })

  it('still leaves status in place when the run produced no assistant text at all', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.complete(),
    ])
    const all = adapter.calls
      .filter((c) => c.kind === 'sendText' || c.kind === 'editMessage')
      .map((c) => c.text ?? '')
    // No empty-string edit on complete (would trip Telegram "not modified").
    expect(all.every((t) => t.length > 0)).toBe(true)
  })

  it('collapses redundant status edits (same status twice = one edit total)', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.toolResult(), // duplicate → should NOT emit a second edit to thinking
      ev.final('done'),
      ev.complete(),
    ])

    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    // thinking (from first tool_result) + final (from complete) = 2
    expect(edits.length).toBe(2)
    expect(edits[0]!.text).toBe('💭 thinking…')
    expect(edits[1]!.text).toBe('done')
  })
})

// ---------------------------------------------------------------------------
// final_only mode
// ---------------------------------------------------------------------------

describe('Renderer — final_only mode', () => {
  let renderer: Renderer
  beforeEach(() => {
    renderer = new Renderer()
  })

  it('happy path: silent until complete, one send with concatenated final text', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'final_only' as ResponseMode })
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('Part 1.'),
      ev.final('Part 2.'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    expect(edits.length).toBe(0)
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('Part 1.\n\nPart 2.')
  })

  it('empty completion: no send at all', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'final_only' as ResponseMode })
    await play(renderer, binding, adapter, [ev.toolStart('Read'), ev.toolResult(), ev.complete()])
    expect(adapter.calls.length).toBe(0)
  })

  it('tool-terminated run with only intermediate text → still sends the last assistant text', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'final_only' as ResponseMode })
    await play(renderer, binding, adapter, [
      ev.intermediate('Here is the summary you asked for.'),
      ev.toolStart('SendTelegram'),
      ev.toolResult(),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('Here is the summary you asked for.')
  })

  it('non-intermediate final is preferred over earlier intermediate text', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'final_only' as ResponseMode })
    await play(renderer, binding, adapter, [
      ev.intermediate('thinking out loud'),
      ev.final('The real answer.'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('The real answer.')
  })

  it('treats text_complete without isIntermediate as final (backwards compat)', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'final_only' as ResponseMode })
    await play(renderer, binding, adapter, [ev.completeText('legacy-shape-text'), ev.complete()])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('legacy-shape-text')
  })
})

// ---------------------------------------------------------------------------
// streaming mode (legacy — regression guard)
// ---------------------------------------------------------------------------

describe('Renderer — streaming mode (legacy)', () => {
  let renderer: Renderer
  beforeEach(() => {
    renderer = new Renderer()
  })

  it('each text_complete finalises its own message (legacy behaviour)', async () => {
    const adapter = makeAdapter()
    const binding = makeBinding({ responseMode: 'streaming' as ResponseMode })
    await play(renderer, binding, adapter, [
      ev.delta('first'),
      ev.completeText('first'),
      ev.delta('second'),
      ev.completeText('second'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    // Two separate messages, one per text_complete cycle.
    expect(sends.length).toBe(2)
    expect(sends[0]!.text).toBe('first')
    expect(sends[1]!.text).toBe('second')
  })
})

// ---------------------------------------------------------------------------
// Legacy config coercion (no responseMode field on BindingConfig)
// ---------------------------------------------------------------------------

describe('Renderer — legacy config coercion', () => {
  it('streamResponses=true with no responseMode → streaming behaviour', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding()
    // Simulate a legacy binding (responseMode field absent).
    ;(binding.config as Partial<BindingConfig>).responseMode = undefined
    binding.config.streamResponses = true

    await play(renderer, binding, adapter, [ev.completeText('hi'), ev.complete()])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('hi')
  })

  it('streamResponses=false with no responseMode → final_only behaviour', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding()
    ;(binding.config as Partial<BindingConfig>).responseMode = undefined
    binding.config.streamResponses = false

    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      ev.toolResult(),
      ev.final('done'),
      ev.complete(),
    ])

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    const edits = adapter.calls.filter((c) => c.kind === 'editMessage')
    expect(edits.length).toBe(0)
    expect(sends.length).toBe(1)
    expect(sends[0]!.text).toBe('done')
  })
})

// ---------------------------------------------------------------------------
// Permissions and errors (mode-agnostic)
// ---------------------------------------------------------------------------

describe('Renderer — permissions and errors', () => {
  it('permission_request sends buttons in chat channel', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding({ approvalChannel: 'chat' })
    await renderer.handle(
      {
        type: 'permission_request',
        sessionId: 's',
        request: {
          requestId: 'r1',
          toolName: 'bash',
          description: 'run tests',
        },
      } as SessionEvent,
      binding,
      adapter,
    )
    const buttons = adapter.calls.filter((c) => c.kind === 'sendButtons')
    expect(buttons.length).toBe(1)
  })

  it('permission_request fires recordPermissionMessage with the rendering binding, requestId, messageId', async () => {
    const recorded: Array<{ bindingId: string; sessionId: string; requestId: string; messageId: string }> = []
    const renderer = new Renderer({
      recordPermissionMessage: (b, requestId, messageId) => {
        recorded.push({
          bindingId: b.id,
          sessionId: b.sessionId,
          requestId,
          messageId,
        })
      },
    })
    const adapter = makeAdapter()
    const binding = makeBinding({ approvalChannel: 'chat' })
    await renderer.handle(
      {
        type: 'permission_request',
        sessionId: 's',
        request: {
          requestId: 'r1',
          toolName: 'bash',
          description: 'run tests',
        },
      } as SessionEvent,
      binding,
      adapter,
    )

    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.bindingId).toBe(binding.id)
    expect(recorded[0]?.sessionId).toBe(binding.sessionId)
    expect(recorded[0]?.requestId).toBe('r1')
    expect(recorded[0]?.messageId).toBeTruthy()
  })

  it('error event emits ❌ message and resets state', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter()
    const binding = makeBinding()
    await play(renderer, binding, adapter, [
      ev.toolStart('Read'),
      { type: 'error', sessionId: 's', error: 'boom' } as SessionEvent,
      ev.complete(), // should be a no-op after reset
    ])
    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    // First send: the progress bubble. Second send: the error message.
    expect(sends.length).toBe(2)
    expect(sends[1]!.text).toContain('❌')
    expect(sends[1]!.text).toContain('boom')
  })
})


describe('Renderer — WhatsApp desktop-only approvals', () => {
  it('permission_request on WhatsApp sends an informational desktop-only message', async () => {
    const renderer = new Renderer()
    const adapter = makeAdapter({ inlineButtons: false, messageEditing: false, markdown: 'whatsapp' })
    ;(adapter as any).platform = 'whatsapp'
    const binding = {
      ...makeBinding({ approvalChannel: 'chat' }),
      platform: 'whatsapp' as const,
      channelId: 'wa-1',
    }

    await renderer.handle(
      {
        type: 'permission_request',
        sessionId: 's',
        request: {
          requestId: 'r1',
          toolName: 'bash',
          description: 'run tests',
        },
      } as SessionEvent,
      binding,
      adapter,
    )

    expect(adapter.calls.filter((c) => c.kind === 'sendButtons')).toHaveLength(0)
    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends).toHaveLength(1)
    expect(sends[0]!.text).toContain('desktop app')
  })

  it('plan_submitted on WhatsApp sends an informational desktop-only message', async () => {
    // POO-565 U5 (D17): the no-button platforms' notice is the localized
    // readyNotice (replacing the old hardcoded desktop-app pointer).
    setupI18n()
    const renderer = new Renderer()
    const adapter = makeAdapter({ inlineButtons: false, messageEditing: false, markdown: 'whatsapp' })
    ;(adapter as any).platform = 'whatsapp'
    const binding = {
      ...makeBinding(),
      platform: 'whatsapp' as const,
      channelId: 'wa-1',
    }

    await renderer.handle(
      {
        type: 'plan_submitted',
        sessionId: 's',
        message: { id: 'm1', role: 'assistant', content: 'Plan ready' } as any,
      } as SessionEvent,
      binding,
      adapter,
    )

    const sends = adapter.calls.filter((c) => c.kind === 'sendText')
    expect(sends).toHaveLength(1)
    expect(sends[0]!.text).toContain(i18n.t('plan.review.readyNotice'))
    expect(adapter.calls.some((c) => c.kind === 'sendButtons')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// POO-664 U2: the errorPresenter seam — true → presenter owns the failure
// (renderer only resets); false/absent → the legacy `❌ ${原文}` chain.
// ---------------------------------------------------------------------------
describe('errorPresenter (POO-664)', () => {
  const errorEvent: SessionEvent = { type: 'error', sessionId: 's', error: 'fetch failed' }

  it('presenter true → the legacy ❌ send is skipped, run state resets', async () => {
    const adapter = makeAdapter()
    const presented: string[] = []
    const renderer = new Renderer({
      errorPresenter: async (event) => {
        presented.push(String((event as { error?: unknown }).error))
        return true
      },
    })
    const binding = makeBinding()
    await renderer.handle(errorEvent, binding, adapter)
    expect(presented).toEqual(['fetch failed'])
    expect(adapter.calls.filter(c => c.kind === 'sendText')).toHaveLength(0)
  })

  it('presenter false → the legacy ❌ ${原文} send runs byte-identical', async () => {
    const adapter = makeAdapter()
    const renderer = new Renderer({
      errorPresenter: async () => false,
    })
    const binding = makeBinding()
    await renderer.handle(errorEvent, binding, adapter)
    const sends = adapter.calls.filter(c => c.kind === 'sendText')
    expect(sends).toHaveLength(1)
    expect(sends[0]!.text).toBe('❌ fetch failed')
  })

  it('presenter throw → the legacy ❌ chain still runs', async () => {
    const adapter = makeAdapter()
    const renderer = new Renderer({
      errorPresenter: async () => { throw new Error('presenter blew up') },
    })
    const binding = makeBinding()
    await renderer.handle(errorEvent, binding, adapter)
    const sends = adapter.calls.filter(c => c.kind === 'sendText')
    expect(sends).toHaveLength(1)
    expect(sends[0]!.text).toBe('❌ fetch failed')
  })
})
