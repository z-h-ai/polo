/**
 * POO-552 (U6/D2) — registry.sendChatFileToSession tests (附录 C 目标选择/
 * 拒发/大小/成功 rows, channel side).
 *
 * Covers:
 *   - no gateway / no bindings → chat_file_unavailable;
 *   - binding present but adapter disconnected → chat_file_adapter_offline;
 *   - connected adapter without media capability → chat_file_unavailable;
 *   - open binding → chat_file_refused_open_channel;
 *   - group binding → chat_file_refused_group;
 *   - single DM binding → sends (adapter receives bytes + name + caption),
 *     returns messageId;
 *   - multiple DM bindings + known last inbound → sends to THAT channel;
 *   - multiple DM bindings + unknown → chat_file_ambiguous_channel with the
 *     candidate list, adapter NOT called;
 *   - size over the platform cap → chat_file_too_large, adapter NOT called;
 *   - SDK errors → mapped closed codes;
 *   - visibility probe: connected media adapter → true; disconnected → false.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { CredentialManager } from '@polo-ai/shared/credentials'
import type { ISessionManager } from '@polo-ai/server-core/handlers'
import { PlatformAttachmentError } from '../adapters/lark/attachment-errors'
import { MessagingGatewayRegistry } from '../registry'
import type { MessagingGateway } from '../gateway'
import type { IncomingMessage, PlatformAdapter, PlatformType } from '../types'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reg-chat-file-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const WS = 'ws-media-send'
const SESS = 'sess-media-send'

function makeStubSessionManager(): ISessionManager {
  return { setAutomationBinder: () => {} } as unknown as ISessionManager
}

function makeStubCredentialManager(): CredentialManager {
  return {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
  } as unknown as CredentialManager
}

interface FakeAdapterOptions {
  platform: PlatformType
  connected?: boolean
  outboundFile?: boolean
  throwOnSend?: unknown
}

type SendCall = { channelId: string; name: string; hasBytes: boolean; caption?: string }

function makeFakeAdapter(opts: FakeAdapterOptions): PlatformAdapter & { sendCalls: SendCall[] } {
  const sendCalls: SendCall[] = []
  const noop = async () => {}
  return {
    platform: opts.platform,
    capabilities: {
      messageEditing: false,
      inlineButtons: false,
      maxButtons: 0,
      maxMessageLength: 4000,
      markdown: 'v2',
      webhookSupport: false,
      ...(opts.outboundFile
        ? { media: { inbound: ['document' as const], outboundImage: true, outboundFile: true } }
        : {}),
    },
    initialize: noop,
    destroy: noop,
    isConnected: () => opts.connected !== false,
    onMessage: () => {},
    onButtonPress: () => {},
    sendText: async () => ({ platform: opts.platform, channelId: 'c', messageId: 't1' }),
    editMessage: noop,
    sendButtons: async () => ({ messageId: 'b1' }),
    sendTyping: noop,
    sendFile: opts.throwOnSend !== undefined
      ? (async () => { throw opts.throwOnSend }) as PlatformAdapter['sendFile']
      : (async (channelId: string, file: Buffer, filename: string, caption?: string) => {
          sendCalls.push({ channelId, name: filename, hasBytes: file.length > 0, ...(caption !== undefined ? { caption } : {}) })
          return { platform: opts.platform, channelId, messageId: 'sent-1' }
        }),
    sendCalls,
  } as PlatformAdapter & { sendCalls: SendCall[] }
}

interface Harness {
  registry: MessagingGatewayRegistry
  gateway: MessagingGateway
  store: ReturnType<MessagingGateway['getBindingStore']>
}

async function makeRegistry(
  adapters: Array<PlatformAdapter & { sendCalls: SendCall[] }>,
): Promise<Harness> {
  const registry = new MessagingGatewayRegistry({
    sessionManager: makeStubSessionManager(),
    credentialManager: makeStubCredentialManager(),
    getMessagingDir: (workspaceId: string) => join(dir, 'workspaces', workspaceId, 'messaging'),
    whatsapp: { workerEntry: '/dev/null' },
  })
  await registry.initializeWorkspace(WS)
  const workspaces = (registry as unknown as { workspaces: Map<string, { gateway: MessagingGateway }> }).workspaces
  const gateway = workspaces.get(WS)!.gateway
  const store = gateway.getBindingStore()
  for (const adapter of adapters) {
    gateway.registerAdapter(adapter)
  }
  // POO-666 U8：投递路由表进程级全局化后，跨测试用例须清底（上一用例注册的路由
  // 会经共享表泄漏进下一用例的 dedupe/差分断言）。
  ;(gateway as unknown as { deliveryRoutes: Map<string, unknown> }).deliveryRoutes.clear()
  return { registry, gateway, store }
}

function bind(harness: Harness, platform: PlatformType, chatId: string, opts: { accessMode?: 'inherit' | 'allow-list' | 'open'; chatType?: 'p2p' | 'group' } = {}) {
  harness.store.bind(
    WS, SESS, platform, chatId, undefined,
    opts.accessMode !== undefined ? { accessMode: opts.accessMode } : undefined,
    undefined, undefined, opts.chatType,
  )
}

function payload(size = 100) {
  const realPath = join(dir, `payload-${Math.random().toString(36).slice(2, 8)}.bin`)
  writeFileSync(realPath, Buffer.alloc(size, 7))
  return { realPath, size, name: 'payload.bin', caption: '给你' }
}

describe('registry.sendChatFileToSession (POO-552 U6)', () => {
  it('no gateway → unavailable', async () => {
    const registry = new MessagingGatewayRegistry({
      sessionManager: makeStubSessionManager(),
      credentialManager: makeStubCredentialManager(),
      getMessagingDir: (w) => join(dir, w),
      whatsapp: { workerEntry: '/dev/null' },
    })
    const result = await registry.sendChatFileToSession('ws-none', SESS, payload())
    expect(result).toMatchObject({ ok: false, code: 'chat_file_unavailable' })
  })

  it('no bindings → unavailable', async () => {
    const { registry } = await makeRegistry([])
    expect(await registry.sendChatFileToSession(WS, SESS, payload()))
      .toMatchObject({ ok: false, code: 'chat_file_unavailable' })
  })

  it('disconnected adapter → adapter_offline', async () => {
    const harness = await makeRegistry([makeFakeAdapter({ platform: 'lark', connected: false, outboundFile: true })])
    bind(harness, 'lark', 'lark-chat-1')
    expect(await harness.registry.sendChatFileToSession(WS, SESS, payload()))
      .toMatchObject({ ok: false, code: 'chat_file_adapter_offline' })
  })

  it('connected adapter without media → unavailable', async () => {
    const harness = await makeRegistry([makeFakeAdapter({ platform: 'lark', outboundFile: false })])
    bind(harness, 'lark', 'lark-chat-1')
    expect(await harness.registry.sendChatFileToSession(WS, SESS, payload()))
      .toMatchObject({ ok: false, code: 'chat_file_unavailable' })
  })

  it('open binding → refused_open_channel', async () => {
    const harness = await makeRegistry([makeFakeAdapter({ platform: 'lark', outboundFile: true })])
    bind(harness, 'lark', 'lark-chat-1', { accessMode: 'open' })
    expect(await harness.registry.sendChatFileToSession(WS, SESS, payload()))
      .toMatchObject({ ok: false, code: 'chat_file_refused_open_channel' })
  })

  it('group binding → refused_group', async () => {
    const harness = await makeRegistry([makeFakeAdapter({ platform: 'lark', outboundFile: true })])
    bind(harness, 'lark', 'lark-chat-1', { chatType: 'group' })
    expect(await harness.registry.sendChatFileToSession(WS, SESS, payload()))
      .toMatchObject({ ok: false, code: 'chat_file_refused_group' })
  })

  it('single DM binding → sends to the bound channel and returns messageId', async () => {
    const adapter = makeFakeAdapter({ platform: 'lark', outboundFile: true })
    const harness = await makeRegistry([adapter])
    bind(harness, 'lark', 'lark-chat-1')
    const result = await harness.registry.sendChatFileToSession(WS, SESS, payload())
    expect(result).toMatchObject({ ok: true, platform: 'lark', name: 'payload.bin', messageId: 'sent-1' })
    expect(adapter.sendCalls).toHaveLength(1)
    expect(adapter.sendCalls[0]!.channelId).toBe('lark-chat-1')
    expect(adapter.sendCalls[0]!.hasBytes).toBe(true)
    expect(adapter.sendCalls[0]!.caption).toBe('给你')
  })

  it('multiple DM bindings → most-recent inbound channel wins', async () => {
    const telegram = makeFakeAdapter({ platform: 'telegram', outboundFile: true })
    const whatsapp = makeFakeAdapter({ platform: 'whatsapp', outboundFile: true })
    const harness = await makeRegistry([telegram, whatsapp])
    bind(harness, 'telegram', 'telegram-chat-1')
    bind(harness, 'whatsapp', 'whatsapp-chat-1')
    // Simulate an inbound landing on the whatsapp channel for this session.
    const msg = {
      platform: 'whatsapp', channelId: 'whatsapp-chat-1', messageId: 'in-9',
      senderId: 'u', text: 'hi', timestamp: Date.now(), raw: {},
    } as IncomingMessage
    const gateway = harness.gateway as unknown as { recordInboundTarget: (s: string, m: IncomingMessage) => void }
    gateway.recordInboundTarget(SESS, msg)
    const result = await harness.registry.sendChatFileToSession(WS, SESS, payload())
    expect(result).toMatchObject({ ok: true, platform: 'whatsapp' })
    expect(whatsapp.sendCalls).toHaveLength(1)
    expect(telegram.sendCalls).toHaveLength(0)
  })

  it('multiple DM bindings without inbound knowledge → ambiguous with candidate list', async () => {
    const telegram = makeFakeAdapter({ platform: 'telegram', outboundFile: true })
    const whatsapp = makeFakeAdapter({ platform: 'whatsapp', outboundFile: true })
    const harness = await makeRegistry([telegram, whatsapp])
    bind(harness, 'telegram', 'telegram-chat-1')
    bind(harness, 'whatsapp', 'whatsapp-chat-1')
    const result = await harness.registry.sendChatFileToSession(WS, SESS, payload())
    expect(result).toMatchObject({ ok: false, code: 'chat_file_ambiguous_channel' })
    if (!result.ok) {
      expect(result.detail).toContain('telegram')
      expect(result.detail).toContain('whatsapp')
    }
    expect(telegram.sendCalls).toHaveLength(0)
    expect(whatsapp.sendCalls).toHaveLength(0)
  })

  it('size over the platform cap → too_large, adapter never called', async () => {
    const adapter = makeFakeAdapter({ platform: 'lark', outboundFile: true })
    const harness = await makeRegistry([adapter])
    bind(harness, 'lark', 'lark-chat-1')
    // Lark outbound file cap is 30MB (U0 table).
    const result = await harness.registry.sendChatFileToSession(WS, SESS, payload(30 * 1024 * 1024 + 1))
    expect(result).toMatchObject({ ok: false, code: 'chat_file_too_large' })
    expect(adapter.sendCalls).toHaveLength(0)
  })

  it('PlatformAttachmentError from the SDK maps onto the closed codes', async () => {
    const tooLarge = makeFakeAdapter({ platform: 'lark', outboundFile: true, throwOnSend: new PlatformAttachmentError('too_large', 'lark', 'boom') })
    const tooLargeHarness = await makeRegistry([tooLarge])
    bind(tooLargeHarness, 'lark', 'lark-chat-1')
    expect(await tooLargeHarness.registry.sendChatFileToSession(WS, SESS, payload()))
      .toMatchObject({ ok: false, code: 'chat_file_too_large' })

    const rejected = makeFakeAdapter({ platform: 'telegram', outboundFile: true, throwOnSend: new Error('upload failed: permission denied') })
    const rejectedHarness = await makeRegistry([rejected])
    bind(rejectedHarness, 'telegram', 'telegram-chat-1')
    const result = await rejectedHarness.registry.sendChatFileToSession(WS, SESS, payload())
    expect(result).toMatchObject({ ok: false, code: 'chat_file_platform_rejected' })
  })

  it('visibility probe: connected media adapter → true; disconnected → false', async () => {
    const up = await makeRegistry([makeFakeAdapter({ platform: 'lark', outboundFile: true })])
    bind(up, 'lark', 'lark-chat-1')
    expect(up.registry.hasMediaCapableBinding(WS, SESS)).toBe(true)

    const down = await makeRegistry([makeFakeAdapter({ platform: 'lark', connected: false, outboundFile: true })])
    bind(down, 'lark', 'lark-chat-2')
    expect(down.registry.hasMediaCapableBinding(WS, SESS)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// POO-665 U4 — the delivery-route candidates: a front-desk-landed session
// (NO BindingStore row) sees and uses send_chat_file through the ephemeral
// delivery routes; real bindings win the dedupe; the synthesized config's
// accessMode is explicitly non-open (a defaulted 'open' would refuse every
// send behind a visible tool).
// ---------------------------------------------------------------------------

describe('registry chat file × delivery routes (POO-665 U4)', () => {
  function registerRoute(harness: Harness, platform: PlatformType, channelId: string): void {
    ;(harness.gateway as unknown as {
      registerDeliveryRoute: (sessionId: string, platform: PlatformType, channelId: string, threadId?: number) => void
    }).registerDeliveryRoute(SESS, platform, channelId, undefined)
  }

  it('delivery-route-only session: visible AND sendable (no BindingStore row)', async () => {
    const adapter = makeFakeAdapter({ platform: 'lark', outboundFile: true })
    const harness = await makeRegistry([adapter])
    registerRoute(harness, 'lark', 'lark-route-1')
    expect(harness.registry.hasMediaCapableBinding(WS, SESS)).toBe(true)
    // The synthesized config's accessMode is EXPLICITLY non-open.
    const synthesized = harness.gateway.deliveryRouteBindings(SESS)
    expect(synthesized).toHaveLength(1)
    expect(synthesized[0]!.config.accessMode).not.toBe('open')
    const result = await harness.registry.sendChatFileToSession(WS, SESS, payload())
    expect(result).toMatchObject({ ok: true, platform: 'lark', messageId: 'sent-1' })
    expect(adapter.sendCalls).toHaveLength(1)
    expect(adapter.sendCalls[0]!.channelId).toBe('lark-route-1')
  })

  it('route + real binding on the SAME channel → deduped (one send, real binding wins)', async () => {
    const adapter = makeFakeAdapter({ platform: 'lark', outboundFile: true })
    const harness = await makeRegistry([adapter])
    bind(harness, 'lark', 'lark-chat-1')
    registerRoute(harness, 'lark', 'lark-chat-1')
    expect(harness.registry.hasMediaCapableBinding(WS, SESS)).toBe(true)
    const result = await harness.registry.sendChatFileToSession(WS, SESS, payload())
    expect(result).toMatchObject({ ok: true, platform: 'lark' })
    expect(adapter.sendCalls).toHaveLength(1)
    expect(adapter.sendCalls[0]!.channelId).toBe('lark-chat-1')
  })

  it('an OPEN real binding refuses even when a delivery route exists for the channel', async () => {
    const adapter = makeFakeAdapter({ platform: 'lark', outboundFile: true })
    const harness = await makeRegistry([adapter])
    bind(harness, 'lark', 'lark-chat-1', { accessMode: 'open' })
    registerRoute(harness, 'lark', 'lark-chat-1')
    // The real binding wins the dedupe → its 'open' accessMode governs.
    expect(await harness.registry.sendChatFileToSession(WS, SESS, payload()))
      .toMatchObject({ ok: false, code: 'chat_file_refused_open_channel' })
  })
})
