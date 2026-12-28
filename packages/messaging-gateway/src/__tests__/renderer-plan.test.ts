/**
 * Renderer — plan_submitted handling for Telegram + Lark.
 *
 * Covers:
 *   - Telegram + short plan: single sendButtons with inline content
 *   - Telegram + long plan: sendButtons with summary + sendFile attachment
 *   - Telegram without token registry: falls back to plain text
 *   - WhatsApp: keeps the legacy plain-text pointer (no buttons, no file)
 *   - Lark: same rich-card flow as Telegram (buttons + optional file)
 *   - recordPlanMessage callback fires for both Telegram and Lark
 */

import { describe, expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { Renderer, type SessionEvent } from '../renderer'
import { PlanTokenRegistry } from '../plan-tokens'
import {
  DEFAULT_BINDING_CONFIG,
  type AdapterCapabilities,
  type ChannelBinding,
  type PlatformAdapter,
  type PlatformType,
  type SentMessage,
  type InlineButton,
} from '../types'

interface Call {
  kind: 'sendText' | 'sendButtons' | 'sendFile' | 'clearButtons'
  channelId: string
  messageId?: string
  text?: string
  buttons?: InlineButton[]
  fileName?: string
  fileSize?: number
}

function makeAdapter(platform: PlatformType = 'telegram'): PlatformAdapter & { calls: Call[] } {
  const calls: Call[] = []
  let nextId = 100

  // Telegram + Lark both support inline buttons via the same `sendButtons`
  // contract; WhatsApp does not. Markdown flavour is informational here —
  // the renderer doesn't gate on it.
  const supportsButtons = platform === 'telegram' || platform === 'lark'
  const markdownByPlatform: Record<PlatformType, AdapterCapabilities['markdown']> = {
    telegram: 'v2',
    lark: 'lark-post',
    whatsapp: 'whatsapp',
    wechat: 'whatsapp',
    wecom: 'whatsapp',
  }
  const caps: AdapterCapabilities = {
    messageEditing: true,
    inlineButtons: supportsButtons,
    maxButtons: 3,
    maxMessageLength: 4096,
    markdown: markdownByPlatform[platform],
    webhookSupport: false,
  }

  return {
    platform,
    capabilities: caps,
    calls,
    async initialize() {},
    async destroy() {},
    isConnected() {
      return true
    },
    onMessage() {},
    onButtonPress() {},
    async sendText(channelId, text) {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendText', channelId, messageId, text })
      return { platform, channelId, messageId } as SentMessage
    },
    async editMessage() {},
    async sendButtons(channelId, text, buttons) {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendButtons', channelId, messageId, text, buttons })
      return { platform, channelId, messageId } as SentMessage
    },
    async sendTyping() {},
    async sendFile(channelId, file, fileName) {
      const messageId = String(nextId++)
      calls.push({ kind: 'sendFile', channelId, messageId, fileName, fileSize: file.length })
      return { platform, channelId, messageId } as SentMessage
    },
    async clearButtons(channelId, messageId) {
      calls.push({ kind: 'clearButtons', channelId, messageId })
    },
  }
}

function makeBinding(platform: PlatformType, id = 'bind-1'): ChannelBinding {
  return {
    id,
    workspaceId: 'ws-1',
    sessionId: 'sess-1',
    platform,
    channelId: 'chan-1',
    enabled: true,
    createdAt: Date.now(),
    config: { ...DEFAULT_BINDING_CONFIG },
  }
}

function planEvent(content: string, planPath = '/tmp/plan.md'): SessionEvent {
  return {
    type: 'plan_submitted',
    sessionId: 'sess-1',
    message: {
      id: 'plan-1',
      role: 'plan',
      content,
      timestamp: Date.now(),
      planPath,
    },
  }
}

describe('Renderer — plan_submitted', () => {
  it('Telegram short plan: sends buttons with inline content', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    await renderer.handle(planEvent('# Plan\n\nStep 1'), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.text).toContain('Plan ready for review')
    expect(sendButtons?.text).toContain('Step 1')
    expect(sendButtons?.buttons).toHaveLength(2)
    expect(sendButtons?.buttons?.[0]?.id).toMatch(/^plan:accept:/)
    expect(sendButtons?.buttons?.[1]?.id).toMatch(/^plan:compact:/)

    // No file attachment for short plans
    expect(adapter.calls.some((c) => c.kind === 'sendFile')).toBe(false)
  })

  it('Telegram long plan: sends buttons + attached file', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    const longPlan = 'line\n'.repeat(1000) // ~5000 chars, above inline limit
    await renderer.handle(planEvent(longPlan), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    const sendFile = adapter.calls.find((c) => c.kind === 'sendFile')

    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.text).toContain('full plan attached')
    expect(sendFile).toBeTruthy()
    expect(sendFile?.fileName).toBe('plan.md')
    expect(sendFile?.fileSize).toBe(Buffer.byteLength(longPlan, 'utf-8'))
  })

  it('Telegram without token registry: falls back to plain text', async () => {
    const renderer = new Renderer() // no planTokens
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    await renderer.handle(planEvent('# Plan'), binding, adapter)

    const text = adapter.calls.find((c) => c.kind === 'sendText')
    expect(text?.text).toContain('Open the desktop app')
    expect(adapter.calls.some((c) => c.kind === 'sendButtons')).toBe(false)
  })

  it('WhatsApp: plain ready notice (POO-565 U5 i18n text), no buttons, no file', async () => {
    setupI18n()
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('whatsapp')
    const binding = makeBinding('whatsapp')

    await renderer.handle(planEvent('# Plan'), binding, adapter)

    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.kind).toBe('sendText')
    // POO-565 U5 (D17): the localized ready notice replaced the old pointer.
    expect(adapter.calls[0]?.text).toContain(i18n.t('plan.review.readyNotice'))
  })

  it('WeChat: plain ready notice for BOTH review states, no buttons (POO-565 U5 D17)', async () => {
    setupI18n()
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const notice = i18n.t('plan.review.readyNotice')
    expect(notice).not.toBe('plan.review.readyNotice')

    for (const review of ['awaiting_review', 'unattended'] as const) {
      const adapter = makeAdapter('wechat')
      const binding = makeBinding('wechat')
      const event = planEvent('# Plan') as SessionEvent & { review?: string }
      event.review = review
      await renderer.handle(event, binding, adapter)

      expect(adapter.calls).toHaveLength(1)
      expect(adapter.calls[0]?.kind).toBe('sendText')
      expect(adapter.calls[0]?.text).toContain(notice)
      expect(adapter.calls.some((c) => c.kind === 'sendButtons')).toBe(false)
    }
  })

  it('WeCom: same plain ready notice path as WeChat (POO-565 U5 D17)', async () => {
    setupI18n()
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('wecom')
    const binding = makeBinding('wecom')
    const event = planEvent('# Plan') as SessionEvent & { review?: string }
    event.review = 'unattended'
    await renderer.handle(event, binding, adapter)

    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.kind).toBe('sendText')
    expect(adapter.calls[0]?.text).toContain(i18n.t('plan.review.readyNotice'))
  })

  it('Lark short plan: sends buttons with inline content (same rich path as Telegram)', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('lark')
    const binding = makeBinding('lark')

    await renderer.handle(planEvent('# Plan\n\nStep 1'), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.text).toContain('Plan ready for review')
    expect(sendButtons?.text).toContain('Step 1')
    expect(sendButtons?.buttons).toHaveLength(2)
    expect(sendButtons?.buttons?.[0]?.id).toMatch(/^plan:accept:/)
    expect(sendButtons?.buttons?.[1]?.id).toMatch(/^plan:compact:/)
    expect(adapter.calls.some((c) => c.kind === 'sendFile')).toBe(false)
  })

  it('Lark long plan: sends buttons + attached file', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('lark')
    const binding = makeBinding('lark')

    const longPlan = 'line\n'.repeat(1000)
    await renderer.handle(planEvent(longPlan), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    const sendFile = adapter.calls.find((c) => c.kind === 'sendFile')
    expect(sendButtons).toBeTruthy()
    expect(sendFile).toBeTruthy()
    expect(sendFile?.fileName).toBe('plan.md')
    expect(sendFile?.fileSize).toBe(Buffer.byteLength(longPlan, 'utf-8'))
  })

  it('Lark recordPlanMessage callback fires with the rendering binding, token, messageId', async () => {
    const tokens = new PlanTokenRegistry()
    const recorded: Array<{ bindingId: string; token: string; messageId: string }> = []
    const renderer = new Renderer({
      planTokens: tokens,
      recordPlanMessage: (b, t, m) => {
        recorded.push({ bindingId: b.id, token: t, messageId: m })
      },
    })
    const adapter = makeAdapter('lark')
    const binding = makeBinding('lark')

    await renderer.handle(planEvent('plan'), binding, adapter)

    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.bindingId).toBe(binding.id)
    expect(recorded[0]?.token).toMatch(/^[A-Za-z0-9_-]{8}$/)
    const resolved = tokens.resolve(recorded[0]!.token)
    expect(resolved?.bindingId).toBe(binding.id)
  })

  it('recordPlanMessage callback fires with the rendering binding, token, messageId', async () => {
    const tokens = new PlanTokenRegistry()
    const recorded: Array<{ bindingId: string; sessionId: string; token: string; messageId: string }> = []
    const renderer = new Renderer({
      planTokens: tokens,
      recordPlanMessage: (b, t, m) => {
        recorded.push({ bindingId: b.id, sessionId: b.sessionId, token: t, messageId: m })
      },
    })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    await renderer.handle(planEvent('plan'), binding, adapter)

    expect(recorded).toHaveLength(1)
    const [rec] = recorded
    expect(rec?.bindingId).toBe(binding.id)
    expect(rec?.sessionId).toBe('sess-1')
    expect(rec?.token).toMatch(/^[A-Za-z0-9_-]{8}$/)
    expect(rec?.messageId).toBe('100')

    // Token was actually issued into the registry — including binding attribution.
    const resolved = tokens.resolve(rec!.token)
    expect(resolved?.sessionId).toBe('sess-1')
    expect(resolved?.bindingId).toBe(binding.id)
  })

  it('Telegram with empty plan content: buttons + hint, no file', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    await renderer.handle(planEvent(''), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.text).toContain('Open the desktop app to see the plan')
    expect(adapter.calls.some((c) => c.kind === 'sendFile')).toBe(false)
  })

  // 多绑定裁定 (POO-565 review): an UNATTENDED submission renders NO approval
  // card on ANY platform — Telegram/Lark included. The turn keeps running
  // (nobody is pausing to review), so the buttons would hang there forever
  // while the plan is already superseded; `awaiting_review` keeps the card.
  it('Telegram unattended: plain ready notice, NO buttons (multi-binding narrowing)', async () => {
    setupI18n()
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')
    const event = planEvent('# Plan\n\nStep 1') as SessionEvent & { review?: string }
    event.review = 'unattended'

    await renderer.handle(event, binding, adapter)

    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.kind).toBe('sendText')
    expect(adapter.calls[0]?.text).toContain(i18n.t('plan.review.readyNotice'))
    expect(adapter.calls.some((c) => c.kind === 'sendButtons')).toBe(false)
    expect(adapter.calls.some((c) => c.kind === 'sendFile')).toBe(false)
  })

  it('Lark unattended: plain ready notice, NO buttons (multi-binding narrowing)', async () => {
    setupI18n()
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('lark')
    const binding = makeBinding('lark')
    const event = planEvent('# Plan') as SessionEvent & { review?: string }
    event.review = 'unattended'

    await renderer.handle(event, binding, adapter)

    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]?.kind).toBe('sendText')
    expect(adapter.calls[0]?.text).toContain(i18n.t('plan.review.readyNotice'))
    expect(adapter.calls.some((c) => c.kind === 'sendButtons')).toBe(false)
  })

  it('Telegram awaiting_review keeps the rich approval card (narrowing only touches unattended)', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')
    const event = planEvent('# Plan\n\nStep 1') as SessionEvent & { review?: string }
    event.review = 'awaiting_review'

    await renderer.handle(event, binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    expect(sendButtons).toBeTruthy()
    expect(sendButtons?.buttons).toHaveLength(2)
  })

  it('a plan_submitted event WITHOUT the review field (old server) keeps the rich card (back-compat)', async () => {
    const tokens = new PlanTokenRegistry()
    const renderer = new Renderer({ planTokens: tokens })
    const adapter = makeAdapter('telegram')
    const binding = makeBinding('telegram')

    // The event as the old U4 server emitted it: no `review` discriminator.
    await renderer.handle(planEvent('# Plan\n\nStep 1'), binding, adapter)

    const sendButtons = adapter.calls.find((c) => c.kind === 'sendButtons')
    expect(sendButtons).toBeTruthy()
  })
})
