/**
 * POO-666 U8 立证修复回归（run1b/run2 两轮真机复现的 P0）：
 * 投递路由注册在**通道工作区网关**（lark 适配器所在），而新会话的回合事件扇出到
 * **会话工作区网关**——实例级路由表使跨网关扇出恒零目标，新会话首条回复静默蒸发。
 * 修复＝路由表进程级全局化（globalDeliveryRoutes 模块单例）＋投递能力随路由走
 * （route.adapter）。本文件钉死跨网关送达语义（结构＝run1b 探针实证可工作形态）。
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MessagingGateway } from '../gateway'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { ConnectorChannelDeps, FrontDeskRouteDecision, IncomingMessage, PlatformAdapter } from '../types'

const WS_A = 'ws-channel'
const WS_B = 'ws-session'

let dirA: string
let dirB: string

beforeEach(() => {
  dirA = mkdtempSync(join(tmpdir(), 'gw-x-a-'))
  dirB = mkdtempSync(join(tmpdir(), 'gw-x-b-'))
})

afterEach(() => {
  rmSync(dirA, { recursive: true, force: true })
  rmSync(dirB, { recursive: true, force: true })
})

interface FakeAdapter extends PlatformAdapter {
  sends: Array<{ channelId: string; text: string }>
}

function makeFakeLarkAdapter(): FakeAdapter {
  const sends: Array<{ channelId: string; text: string }> = []
  const noop = async () => {
    throw new Error('unused')
  }
  return {
    platform: 'lark',
    capabilities: {
      messageEditing: false,
      inlineButtons: false,
      maxButtons: 0,
      maxMessageLength: 4000,
      markdown: 'whatsapp',
      webhookSupport: false,
    },
    initialize: async () => {},
    destroy: async () => {},
    isConnected: () => true,
    onMessage: (_handler: (m: IncomingMessage) => Promise<void>) => {},
    onButtonPress: () => {},
    sendText: mock(async (channelId: string, text: string) => {
      sends.push({ channelId, text })
      return { platform: 'lark' as const, channelId, messageId: `om-sent-${sends.length}` }
    }),
    editMessage: noop,
    sendButtons: noop,
    sendTyping: async () => {},
    sendFile: noop,
    sends,
  } as unknown as FakeAdapter
}

function makeDeps(): ConnectorChannelDeps {
  return {
    isManaged: (_ws, platform) => platform === 'lark',
    getOwnerIds: mock(async () => ['ENCRYPTED::owner']),
    redeemClaimCode: mock(async () => false),
    resolveUnboundTarget: mock(async () => null),
    onOwnerMessageAccepted: mock(() => {}),
    routeWithFrontDesk: mock(async (): Promise<FrontDeskRouteDecision> => ({ kind: 'replied', landedSessionId: 'sess-x', dispatched: true })),
  }
}

/** 双网关：A＝通道工作区（持 lark 适配器）；B＝会话工作区（无适配器）。 */
function makePair(): { gatewayA: MessagingGateway; gatewayB: MessagingGateway; adapterA: FakeAdapter } {
  const adapterA = makeFakeLarkAdapter()
  const sm = { sendMessage: async () => {}, getSession: async (id: string) => ({ id }) }
  const gatewayA = new MessagingGateway({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessionManager: sm as any,
    workspaceId: WS_A,
    storageDir: dirA,
    connectorChannel: makeDeps(),
  })
  gatewayA.registerAdapter(adapterA)
  const gatewayB = new MessagingGateway({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessionManager: sm as any,
    workspaceId: WS_B,
    storageDir: dirB,
    connectorChannel: makeDeps(),
  })
  return { gatewayA, gatewayB, adapterA }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 80))

describe('POO-666 U8 跨网关投递（路由表进程级全局化）', () => {
  it('核心回归：路由在通道网关（A）注册、会话事件从会话网关（B）扇出 → 回复经 A 适配器送达', async () => {
    const { gatewayA, gatewayB, adapterA } = makePair()
    ;(gatewayA as unknown as {
      registerDeliveryRoute: (sessionId: string, platform: string, channelId: string, threadId?: number) => void
    }).registerDeliveryRoute('sess-x', 'lark', 'chat-x', undefined)
    expect(gatewayB.deliveryRoutesFor('sess-x')).toHaveLength(1)

    gatewayB.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS_B }, { type: 'text_complete', sessionId: 'sess-x', text: '回复正文含 20', isIntermediate: false } as never)
    gatewayB.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS_B }, { type: 'complete', sessionId: 'sess-x' } as never)
    await settle()
    expect(adapterA.sends).toHaveLength(1)
    expect(adapterA.sends[0]!.channelId).toBe('chat-x')
    expect(adapterA.sends[0]!.text).toContain('20')
  })

  it('complete 全局清理：送达后同会话再扇出 → 零目标不重复投递', async () => {
    const { gatewayA, gatewayB, adapterA } = makePair()
    ;(gatewayA as unknown as {
      registerDeliveryRoute: (sessionId: string, platform: string, channelId: string, threadId?: number) => void
    }).registerDeliveryRoute('sess-y', 'lark', 'chat-y', undefined)
    gatewayB.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS_B }, { type: 'text_complete', sessionId: 'sess-y', text: '回复一', isIntermediate: false } as never)
    gatewayB.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS_B }, { type: 'complete', sessionId: 'sess-y' } as never)
    await settle()
    const sendsAfterFirst = adapterA.sends.length
    expect(sendsAfterFirst).toBeGreaterThanOrEqual(1)

    gatewayB.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS_B }, { type: 'text_complete', sessionId: 'sess-y', text: '回复二', isIntermediate: false } as never)
    await settle()
    expect(adapterA.sends.filter(s => s.text === '回复二')).toHaveLength(0)
  })

  it('孤儿会话事件（无路由）→ 零目标静默', async () => {
    const { gatewayB, adapterA } = makePair()
    gatewayB.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS_B }, { type: 'text_complete', sessionId: 'sess-orphan', text: '孤儿', isIntermediate: false } as never)
    gatewayB.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS_B }, { type: 'complete', sessionId: 'sess-orphan' } as never)
    await settle()
    expect(adapterA.sends).toHaveLength(0)
  })
})
