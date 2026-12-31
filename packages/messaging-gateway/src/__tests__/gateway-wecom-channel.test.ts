/**
 * Gateway ↔ 企微平台 (POO-516 V11) — the managed-platform slice of the
 * connector-channel chain over platform 'wecom':
 *
 *   - 'wecom' is a KNOWN platform (isKnownPlatform accepts it; the pairing
 *     code path does not reject it);
 *   - the owner gate runs over the wecom channel END TO END (stranger →
 *     claim → owner+binding → route), the inbound door fed exactly like the
 *     V10 driver hooks feed it in production;
 *   - the INSPECTION sweep (updateConfig over unconfigured platforms) never
 *     unregisters a wecom EXTERNAL adapter — the wecom channel is
 *     lifecycle-owned by the orchestrator (POO-516: 巡检不注销桥接适配器).
 */
import { afterEach, beforeEach, describe, expect, it, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MessagingGateway } from '../gateway'
import { isKnownPlatform } from '../registry'
import type { ConnectorChannelDeps, IncomingMessage, PlatformAdapter } from '../types'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gw-wecom-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const COPY = {
  strangerReply: '你好，我只服务我的主人。这条通道连不通其他会话。',
  claimAccepted: '认主成功，以后这里就是我们的对话。',
  targetUnavailable: '收到了，但现在暂时没法开工，稍后再试。',
  scopeInactive: '这个空间现在不是 Polo 正在看的空间，先在 Polo 里切过去再聊。',
}

const WS = 'ws-wecom'

function makeMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    platform: 'wecom',
    channelId: 'ENCRYPTED::aW1hZ2luZQ==',
    messageId: 'msg-wecom-1',
    senderId: 'ENCRYPTED::aW1hZ2luZQ==',
    text: '帮我看一下部署清单',
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

interface FakeAdapter extends PlatformAdapter {
  sends: Array<{ channelId: string; text: string }>
  handlers: Array<(m: IncomingMessage) => Promise<void>>
}

function makeFakeWecomAdapter(): FakeAdapter {
  const sends: Array<{ channelId: string; text: string }> = []
  const handlers: Array<(m: IncomingMessage) => Promise<void>> = []
  const noop = async () => {
    throw new Error('unused')
  }
  let connected = false
  return {
    platform: 'wecom',
    capabilities: {
      messageEditing: false,
      inlineButtons: false,
      maxButtons: 0,
      maxMessageLength: 4000,
      markdown: 'whatsapp',
      webhookSupport: false,
    },
    initialize: async () => { connected = true },
    destroy: async () => { connected = false },
    isConnected: () => connected,
    onMessage: (handler: (m: IncomingMessage) => Promise<void>) => { handlers.push(handler) },
    onButtonPress: () => {},
    sendText: mock(async (channelId: string, text: string) => {
      sends.push({ channelId, text })
      return { platform: 'wecom', channelId, messageId: `srv-${sends.length}` }
    }),
    editMessage: noop,
    sendButtons: noop,
    sendTyping: async () => {},
    sendFile: noop,
    sends,
    handlers,
  } as unknown as FakeAdapter
}

function makeDeps(state: { owners: string[]; redeemOk: boolean; resolvedTarget: string | null }): ConnectorChannelDeps {
  return {
    isManaged: (_ws, platform) => platform === 'wecom',
    getOwnerIds: mock(async () => state.owners),
    redeemClaimCode: mock(async () => state.redeemOk),
    resolveUnboundTarget: mock(async () => state.resolvedTarget),
    onOwnerMessageAccepted: mock(() => {}),
    getMessagingCopy: () => COPY,
  }
}

async function makeGateway(deps: ConnectorChannelDeps, opts: { seedOutbound?: Array<{ messageId: string; sessionId: string }> } = {}) {
  if (opts.seedOutbound) {
    const { OutboundLog } = await import('../outbound-log')
    const log = new OutboundLog(dir)
    for (const o of opts.seedOutbound) {
      log.record({ platform: 'wecom', messageId: o.messageId, sessionId: o.sessionId, at: Date.now() })
    }
  }
  const sessionManager = {
    sendMessage: mock(async (..._args: unknown[]) => {}),
    getSession: mock(async (sessionId: string) => ({ id: sessionId, name: 'S' })),
  }
  const gateway = new MessagingGateway({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessionManager: sessionManager as any,
    workspaceId: WS,
    storageDir: dir,
    connectorChannel: deps,
  })
  const adapter = makeFakeWecomAdapter()
  await adapter.initialize({})
  gateway.registerAdapter(adapter)
  await gateway.start()
  expect(adapter.handlers).toHaveLength(1)
  // POO-665: the merge layer's test-side drain (route-completed semantics).
  const rawHandle = adapter.handlers[0]!
  return {
    gateway,
    sessionManager,
    adapter,
    handle: async (m: IncomingMessage) => {
      await rawHandle(m)
      await gateway.drainInboundMerge()
    },
  }
}

describe('wecom platform (POO-516 V11)', () => {
  test('wecom is a KNOWN platform (the pairing path accepts it)', () => {
    expect(isKnownPlatform('wecom')).toBe(true)
    expect(isKnownPlatform('wexcom')).toBe(false)
  })

  test('owner gate over the wecom channel: stranger reply then claim (owners empty)', async () => {
    const state = { owners: [] as string[], redeemOk: true, resolvedTarget: null as string | null }
    const { gateway, sessionManager, adapter, handle } = await makeGateway(makeDeps(state))

    // STRANGER (owners empty): fixed reply, NO session, no route.
    await handle(makeMsg({ text: '你好' }))
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(adapter.sends).toEqual([{ channelId: 'ENCRYPTED::aW1hZ2luZQ==', text: COPY.strangerReply }])

    // CLAIM: the bare 6-digit code redeems → accept reply; the claim is a
    // CONTROL message — it never routes into a session and never binds (P2-4).
    await handle(makeMsg({ messageId: 'msg-wecom-claim', text: '246810' }))
    expect(adapter.sends).toEqual([
      { channelId: 'ENCRYPTED::aW1hZ2luZQ==', text: COPY.strangerReply },
      { channelId: 'ENCRYPTED::aW1hZ2luZQ==', text: COPY.claimAccepted },
    ])
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::aW1hZ2luZQ==')).toBeUndefined()
  })

  test('owner + binding routes; the reply rides the adapter', async () => {
    const state = { owners: ['ENCRYPTED::aW1hZ2luZQ=='], redeemOk: false, resolvedTarget: null }
    const { gateway, sessionManager, adapter, handle } = await makeGateway(makeDeps(state))
    gateway.getBindingStore().bind(WS, 'sess-wecom', 'wecom', 'ENCRYPTED::aW1hZ2luZQ==', undefined, { responseMode: 'final_only' })

    await handle(makeMsg({ messageId: 'msg-wecom-2', text: '查一下进度' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-wecom')
    // final_only: silent until complete — the complete event delivers the reply.
    expect(adapter.sends).toHaveLength(0)
    const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
    gateway.onSessionEvent(
      RPC_CHANNELS.sessions.EVENT,
      { to: 'workspace' as const, workspaceId: WS },
      { type: 'text_complete', sessionId: 'sess-wecom', text: '部署清单第三项已完成', isIntermediate: false },
    )
    gateway.onSessionEvent(
      RPC_CHANNELS.sessions.EVENT,
      { to: 'workspace' as const, workspaceId: WS },
      { type: 'complete', sessionId: 'sess-wecom' },
    )
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(adapter.sends.some(s => s.text.includes('部署清单第三项已完成'))).toBe(true)
  })

  test('quote continuation over wecom routes to the quoted session', async () => {
    const state = { owners: ['ENCRYPTED::aW1hZ2luZQ=='], redeemOk: false, resolvedTarget: null }
    const { gateway, sessionManager, handle } = await makeGateway(makeDeps(state), {
      seedOutbound: [{ messageId: 'srv-quote-1', sessionId: 'sess-quoted' }],
    })
    await handle(makeMsg({
      messageId: 'msg-wecom-quote',
      text: '这句话展开说说',
      replyToMessageId: 'srv-quote-1',
    }))
    // The route lands the message in the quoted conversation.
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-quoted')
    // 引用命中不改绑 is the FRONT-DESK contract (V7 wires routeWithFrontDesk
    // and consumes ctx.quotedSessionId). THIS harness runs the LEGACY chain
    // (no front desk wired) — its quote hit REBINDS the channel, byte
    // identical to the pre-V7 behavior.
    const binding = gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::aW1hZ2luZQ==')
    expect(binding?.sessionId).toBe('sess-quoted')
  })

  test('the INSPECTION sweep never unregisters a wecom external adapter (巡检不注销)', async () => {
    const { MessagingGatewayRegistry } = await import('../registry')
    const registry = new MessagingGatewayRegistry({
      sessionManager: { sendMessage: async () => {} } as never,
      credentialManager: { get: async () => null, set: async () => {}, delete: async () => {} } as never,
      getMessagingDir: () => dir,
      logger: { info() {}, warn() {}, error() {}, debug() {}, child() { return this } } as never,
    })
    const adapter = makeFakeWecomAdapter()
    await registry.registerExternalAdapter(WS, adapter)
    expect(adapter.isConnected()).toBe(true)

    // The inspection sweep (updateConfig over platforms WITHOUT a wecom
    // entry — the unconfigured-platform unregister loop) must leave the
    // wecom bridged adapter CONNECTED: the orchestrator owns its lifecycle.
    await registry.updateConfig(WS, { enabled: true, platforms: {} })
    expect(adapter.isConnected()).toBe(true)
  })
})
