/**
 * Gateway ↔ FRONT DESK (POO-514 V7) — the routeWithFrontDesk seam, against a
 * FAKE front desk injected into ConnectorChannelDeps:
 *
 *   - session decision → sendMessage(invocationSource messaging) with NO
 *     binding write (易错 #1: 第二条必须绕不过前台);
 *   - session decision WITH pin → a pinned=true binding is written;
 *   - replied → the gateway sends NOTHING extra (the controller already
 *     delivered the reply text — 易错 #3);
 *   - unavailable → targetUnavailable copy;
 *   - quote hit → ctx.quotedSessionId passed, NO rebind (易错 #2);
 *   - legacy non-pinned binding → unbound on first hit (迁移), front desk
 *     called WITHOUT pinnedSessionId;
 *   - pinned binding → ctx.pinnedSessionId passed;
 *   - host WITHOUT routeWithFrontDesk → the legacy chain byte-identical
 *     (quote rebinds — gateway-connector-channel.test.ts's rebind assertion
 *     stays correct for the uninstalled case).
 */
import { afterEach, beforeEach, describe, expect, it, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MessagingGateway } from '../gateway'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type {
  ConnectorChannelDeps,
  FrontDeskRouteContext,
  FrontDeskRouteDecision,
  IncomingMessage,
  PlatformAdapter,
} from '../types'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gw-front-desk-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const WS = 'ws-fd'

interface FrontDeskCall {
  ws: string
  platform: string
  text: string
  ctx: FrontDeskRouteContext
}

interface FakeSessionManager {
  sendMessage: ReturnType<typeof mock>
  getSession: ReturnType<typeof mock>
}

function makeFakeSessionManager(): FakeSessionManager {
  return {
    sendMessage: mock(async (..._args: unknown[]) => {}),
    getSession: mock(async (sessionId: string) => ({ id: sessionId, name: 'S' })),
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
      return { platform: 'wecom' as const, channelId, messageId: `srv-${sends.length}` }
    }),
    editMessage: noop,
    sendButtons: noop,
    sendTyping: async () => {},
    sendFile: noop,
    sends,
    handlers,
  } as unknown as FakeAdapter
}

const OWNERS = ['ENCRYPTED::owner']

function makeManagedDeps(input: {
  frontDesk: (ws: string, platform: string, msg: IncomingMessage, ctx: FrontDeskRouteContext) => Promise<FrontDeskRouteDecision>
}): ConnectorChannelDeps {
  return {
    isManaged: (_ws, platform) => platform === 'wecom',
    getOwnerIds: mock(async () => OWNERS),
    redeemClaimCode: mock(async () => false),
    resolveUnboundTarget: mock(async () => null),
    onOwnerMessageAccepted: mock(() => {}),
    routeWithFrontDesk: mock(async (ws, platform, msg, ctx) => input.frontDesk(ws, platform, msg, ctx)),
  }
}

async function makeGateway(
  deps: ConnectorChannelDeps,
  opts: { seedOutbound?: Array<{ messageId: string; sessionId: string; textPrefix?: string }> } = {},
) {
  if (opts.seedOutbound) {
    const { OutboundLog } = await import('../outbound-log')
    const log = new OutboundLog(dir)
    for (const o of opts.seedOutbound) {
      log.record({
        platform: 'wecom',
        messageId: o.messageId,
        sessionId: o.sessionId,
        at: Date.now(),
        ...(o.textPrefix !== undefined ? { textPrefix: o.textPrefix } : {}),
      })
    }
  }
  const sessionManager = makeFakeSessionManager()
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
  // POO-665: the inbound merge layer admits the message and dispatches it on
  // a (real-timer) window — the test face drains the layer so `await
  // handle()` keeps its "the route completed" semantics (生产路径不等待).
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

function makeMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    platform: 'wecom',
    channelId: 'ENCRYPTED::owner',
    messageId: 'in-1',
    senderId: 'ENCRYPTED::owner',
    text: 'hello',
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

describe('gateway front-desk seam (POO-514 V7)', () => {
  test('session decision routes + no binding; pin decision writes pinned binding', async () => {
    let decision: FrontDeskRouteDecision = { kind: 'session', sessionId: 'sess-fd' }
    const fdCalls: FrontDeskCall[] = []
    const deps = makeManagedDeps({
      frontDesk: async (ws, platform, msg, ctx) => {
        fdCalls.push({ ws, platform, text: msg.text, ctx })
        return decision
      },
    })
    const { gateway, sessionManager, handle } = await makeGateway(deps)

    await handle(makeMsg({ messageId: 'in-1', text: '帮我看一下部署清单' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect((sessionManager.sendMessage.mock.calls[0]?.[0] as string)).toBe('sess-fd')
    // invocationSource messaging rides the send options.
    expect((sessionManager.sendMessage.mock.calls[0]?.[4] as { invocationSource?: string }).invocationSource).toBe('messaging')
    // 易错 #1: NO binding written without pin.
    expect(gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')).toBeUndefined()

    // The SECOND message re-enters the front desk (第二条绕不过前台).
    await handle(makeMsg({ messageId: 'in-2', text: '继续' }))
    expect(fdCalls).toHaveLength(2)
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(2)

    // Now a pin decision: the binding lands pinned=true.
    decision = { kind: 'session', sessionId: 'sess-fd', pin: true }
    await handle(makeMsg({ messageId: 'in-3', text: '钉住这里' }))
    const binding = gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')
    expect(binding?.sessionId).toBe('sess-fd')
    expect(binding?.pinned).toBe(true)
    expect(binding?.config.responseMode).toBe('final_only')

    // The pinned binding then feeds ctx.pinnedSessionId (no front-desk call
    // needed to see it — the next message's fd call carries it).
    decision = { kind: 'session', sessionId: 'sess-fd' }
    await handle(makeMsg({ messageId: 'in-4', text: '随便说说' }))
    expect(fdCalls[fdCalls.length - 1]!.ctx.pinnedSessionId).toBe('sess-fd')
  })

  test('replied decision → the gateway sends nothing extra', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied' }),
    })
    const { sessionManager, adapter, handle } = await makeGateway(deps)

    await handle(makeMsg({ text: '最近聊了什么' }))
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    // The controller delivered the ask text; the gateway adds nothing.
    expect(adapter.sends).toHaveLength(0)
  })

  test('修复轮 P1-1: replied + landedSessionId → non-pinned final_only DELIVERY binding; it survives the next inbound (no 迁移 sweep), front desk still sees every message', async () => {
    const fdCalls: FrontDeskCall[] = []
    const deps = makeManagedDeps({
      frontDesk: async (_ws, _platform, msg, ctx) => {
        fdCalls.push({ ws: _ws, platform: _platform, text: msg.text, ctx })
        return { kind: 'replied', landedSessionId: 'sess-landed' }
      },
    })
    const { gateway, sessionManager, handle } = await makeGateway(deps)

    await handle(makeMsg({ messageId: 'in-1', text: '继续部署清单核对' }))
    // R2 B2: the reply-delivery route is EPHEMERAL (not a BindingStore row —
    // a per-channel row cannot carry parallel tasks). One route for the
    // landing; the channel carries NO routing row at all.
    expect(gateway.deliveryRoutesFor('sess-landed')).toEqual([
      { platform: 'wecom', channelId: 'ENCRYPTED::owner', sessionId: 'sess-landed' },
    ])
    expect(gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')).toBeUndefined()

    // The SECOND message: no BindingStore row to sweep, and the front desk is
    // consulted again (易错 #1 intact — no inbound bypass exists).
    await handle(makeMsg({ messageId: 'in-2', text: '再补一点' }))
    expect(fdCalls).toHaveLength(2)
    expect(fdCalls[1]!.ctx.pinnedSessionId).toBeUndefined()
    // The landing itself is NOT re-sent by the gateway (the front desk owns
    // the sendMessage; 'replied' consumes the message).
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
  })

  test('修复轮 ROUTE-14: pinned + landed DIFFERENT session → pin released, UNPIN_ACK sent, delivery binding follows the landing', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 'sess-new' }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)
    // The user pinned sess-old via the session menu (V8).
    gateway.getBindingStore().bind(WS, 'sess-old', 'wecom', 'ENCRYPTED::owner', undefined, { responseMode: 'final_only' }, undefined, true)

    await handle(makeMsg({ messageId: 'in-1', text: '新开一个' }))
    // R2 B2: the pinned BindingStore row is RELEASED (user-declared rows are
    // the only thing the store carries) and the delivery route follows the
    // new landing.
    expect(gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')).toBeUndefined()
    expect(gateway.deliveryRoutesFor('sess-new')).toHaveLength(1)
    // The 解除 confirmation rides a plain sendText.
    expect(adapter.sends).toHaveLength(1)
    expect(adapter.sends[0]!.text).toBe('好，这个聊天软件不再固定在刚才那个会话上。')
  })

  test('修复轮 ROUTE-14: pinned + landed SAME session → the pinned binding is kept, no ack noise', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 'sess-old' }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)
    gateway.getBindingStore().bind(WS, 'sess-old', 'wecom', 'ENCRYPTED::owner', undefined, { responseMode: 'final_only' }, undefined, true)

    await handle(makeMsg({ messageId: 'in-1', text: '接着做' }))
    const binding = gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')
    expect(binding?.sessionId).toBe('sess-old')
    expect(binding?.pinned).toBe(true)
    expect(adapter.sends).toHaveLength(0)
  })

  test('R2 B2 (ROUTE-16): parallel tasks keep BOTH delivery routes; each settled turn clears ITS routes; the surviving task still delivers', async () => {
    const landed: string[] = []
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: landed[landed.length - 1]! }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)

    // Task A lands, then task B lands — same channel, two routes.
    landed.push('sess-a')
    await handle(makeMsg({ messageId: 'in-1', text: '跑一个长任务' }))
    landed.push('sess-b')
    await handle(makeMsg({ messageId: 'in-2', text: '再跑一个' }))
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(1)
    expect(gateway.deliveryRoutesFor('sess-b')).toHaveLength(1)

    // Task B settles first: its route is cleared, A's survives.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'text_complete', sessionId: 'sess-b', text: '周报好了。', isIntermediate: false } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-b' } as never)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(adapter.sends.some(s => s.text.includes('周报好了。'))).toBe(true)
    expect(gateway.deliveryRoutesFor('sess-b')).toHaveLength(0)
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(1)

    // Task A settles later: ITS reply still arrives, then its route clears.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'text_complete', sessionId: 'sess-a', text: '运费已改成九折。', isIntermediate: false } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-a' } as never)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(adapter.sends.some(s => s.text.includes('运费'))).toBe(true)
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(0)
  })

  test('R3 P1 (R4 收窄): a PAUSED settlement (plan handoff) keeps the route — the final answer after approval still arrives', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 'sess-a' }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)
    await handle(makeMsg({ messageId: 'in-1', text: '继续部署清单核对' }))
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(1)

    // SessionManager PAUSE path (R4: plan review — permission_request is NOT
    // a pause; the plain prompt never emits a pause-complete): the handoff
    // emits request + complete while the turn is NOT done.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'plan_submitted', sessionId: 'sess-a', message: { id: 'p1', role: 'plan', content: '# plan' } } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-a' } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(1) // the route SURVIVED the pause

    // The user approves → the turn resumes and really finishes → answer delivered, then the route clears.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'text_complete', sessionId: 'sess-a', text: '测试全过，运费已改成九折。', isIntermediate: false } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-a' } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(adapter.sends.some(s => s.text.includes('运费已改成九折'))).toBe(true)
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(0)
  })

  test('POO-565 U5: an UNATTENDED plan_submitted (review:"unattended") does NOT pause — the continuing turn settles its own route', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 'sess-a' }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)
    await handle(makeMsg({ messageId: 'in-1', text: '继续部署清单核对' }))
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(1)

    // The WeChat turn's plan submission is UNATTENDED: nobody can review, the
    // turn is NOT paused and no approval resumes it — the model keeps going.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'plan_submitted', sessionId: 'sess-a', review: 'unattended', message: { id: 'p1', role: 'plan', content: '# plan' } } as never)
    // The continuing turn settles with a normal complete — the route must
    // clear (a phantom pause would have kept it pinned past the real end).
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'text_complete', sessionId: 'sess-a', text: '没人审批，我按当前权限直接干完了。', isIntermediate: false } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-a' } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(adapter.sends.some(s => s.text.includes('直接干完了'))).toBe(true)
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(0)
  })

  test('R3 顺手: an INTERRUPTED (cancelled) chat turn clears its route — later DESKTOP replies do not leak to the chat', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 'sess-a' }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)
    await handle(makeMsg({ messageId: 'in-1', text: '继续部署清单核对' }))
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(1)

    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'interrupted', sessionId: 'sess-a' } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(0)

    // On the desktop, the user keeps working in this session — no chat leak.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'text_complete', sessionId: 'sess-a', text: '桌面上的继续追问的回复', isIntermediate: false } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-a' } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(adapter.sends.some(s => s.text.includes('桌面上的继续追问的回复'))).toBe(false)
  })

  test('R4 回归: a PLAIN permission prompt is NOT a pause — the real final complete clears the route normally', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 'sess-a' }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)
    await handle(makeMsg({ messageId: 'in-1', text: '继续部署清单核对' }))
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(1)

    // A plain tool permission prompt: SessionManager does NOT emit a
    // pause-complete after it — the turn just continues to its real end.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'permission_request', sessionId: 'sess-a', request: { requestId: 'r1' } } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'text_complete', sessionId: 'sess-a', text: '运费已改成九折。', isIntermediate: false } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-a' } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    // The route is cleared at the REAL end (no leaked marker pinning it).
    expect(gateway.deliveryRoutesFor('sess-a')).toHaveLength(0)
    // Later DESKTOP turns of this session do not leak into the chat.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'text_complete', sessionId: 'sess-a', text: '桌面上的追问的回复', isIntermediate: false } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-a' } as never)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(adapter.sends.some(s => s.text.includes('桌面上的追问的回复'))).toBe(false)
  })

  test('unavailable decision → targetUnavailable copy', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'unavailable' }),
    })
    const { adapter, handle } = await makeGateway(deps)

    await handle(makeMsg({ text: '你好' }))
    expect(adapter.sends).toHaveLength(1)
    expect(adapter.sends[0]!.text).toBe('收到了，但现在暂时没法开工，稍后再试。')
  })

  test('quote hit → ctx.quotedSessionId passed, NO rebind (易错 #2)', async () => {
    const fdCalls: FrontDeskCall[] = []
    const deps = makeManagedDeps({
      frontDesk: async (_ws, _platform, _msg, ctx) => {
        fdCalls.push({ ws: _ws, platform: _platform, text: _msg.text, ctx })
        return { kind: 'session', sessionId: 'sess-quoted' }
      },
    })
    const { gateway, sessionManager, handle } = await makeGateway(deps, {
      seedOutbound: [{ messageId: 'srv-quote-1', sessionId: 'sess-quoted' }],
    })

    await handle(makeMsg({ messageId: 'in-quote', text: '这句话展开说说', replyToMessageId: 'srv-quote-1' }))
    expect(fdCalls).toHaveLength(1)
    expect(fdCalls[0]!.ctx.quotedSessionId).toBe('sess-quoted')
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-quoted')
    // 易错 #2: NO rebind — the channel binding stays untouched.
    expect(gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')).toBeUndefined()
  })

  test('quotedText prefix lookup → ctx.quotedSessionId (V10 反查)', async () => {
    const fdCalls: FrontDeskCall[] = []
    const deps = makeManagedDeps({
      frontDesk: async (_ws, _platform, msg, ctx) => {
        fdCalls.push({ ws: _ws, platform: _platform, text: msg.text, ctx })
        return { kind: 'session', sessionId: 'sess-prefixed' }
      },
    })
    const { sessionManager, handle } = await makeGateway(deps, {
      seedOutbound: [{ messageId: 'srv-prefix', sessionId: 'sess-prefixed', textPrefix: '先看这份周报' }],
    })
    void sessionManager

    await handle(makeMsg({ messageId: 'in-prefix', text: '先看这份周报的结论部分', quotedText: '先看这份周报的结论部分' }))
    expect(fdCalls).toHaveLength(1)
    expect(fdCalls[0]!.ctx.quotedSessionId).toBe('sess-prefixed')
  })

  test('修复轮 P1-8: 真实出站 send 自动记 textPrefix —— 下一条 quotedText 前缀反查命中（读写两端贯通）', async () => {
    // The gateway hands the renderer a recordOutbound that now carries the
    // sent text; a delivery binding rides a landing decision so the session
    // event fan-out reaches the adapter.
    const fdCalls: FrontDeskCall[] = []
    const deps = makeManagedDeps({
      frontDesk: async (_ws, _platform, msg, ctx) => {
        fdCalls.push({ ws: _ws, platform: _platform, text: msg.text, ctx })
        if (ctx.quotedSessionId !== undefined) return { kind: 'replied', landedSessionId: ctx.quotedSessionId }
        return { kind: 'replied', landedSessionId: 'sess-quoted' }
      },
    })
    const { gateway, adapter, handle } = await makeGateway(deps)

    // ① A front-desk landing → delivery route for sess-quoted.
    await handle(makeMsg({ messageId: 'in-land', text: '帮我看一下部署清单' }))
    expect(gateway.deliveryRoutesFor('sess-quoted')).toHaveLength(1)

    // ② The session's final reply flows through the fan-out → the adapter
    //    sends → recordOutbound archives it WITH a textPrefix (P1-8).
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'text_complete', sessionId: 'sess-quoted', text: '运费已改成九折。', isIntermediate: false } as never)
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-quoted' } as never)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(adapter.sends.some(s => s.text.includes('运费已改成九折。'))).toBe(true)

    // ③ The owner QUOTES that reply by text (no message id on this platform)
    //    → the prefix lookup resolves the quoted session WITHOUT a manual
    //    seedOutbound entry — the write side exists now.
    await handle(makeMsg({ messageId: 'in-quote', text: '这句话展开说说', quotedText: '运费已改成九折。' }))
    expect(fdCalls[fdCalls.length - 1]!.ctx.quotedSessionId).toBe('sess-quoted')
  })

  test('legacy non-pinned binding → unbound on first hit (迁移), no ctx.pinnedSessionId', async () => {
    const fdCalls: FrontDeskCall[] = []
    const deps = makeManagedDeps({
      frontDesk: async (_ws, _platform, _msg, ctx) => {
        fdCalls.push({ ws: _ws, platform: _platform, text: _msg.text, ctx })
        return { kind: 'session', sessionId: 'sess-fd' }
      },
    })
    const { gateway, handle } = await makeGateway(deps)
    // A pre-V7 transitional binding (no pinned field).
    gateway.getBindingStore().bind(WS, 'sess-legacy', 'wecom', 'ENCRYPTED::owner')

    await handle(makeMsg({ text: '第一条消息' }))
    // 迁移: the legacy binding is unbound on first hit.
    expect(gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')).toBeUndefined()
    // The front desk runs WITHOUT pinnedSessionId.
    expect(fdCalls).toHaveLength(1)
    expect(fdCalls[0]!.ctx.pinnedSessionId).toBeUndefined()
  })

  test('host WITHOUT routeWithFrontDesk → the legacy chain stays (quote rebinds, binding routes)', async () => {
    const deps: ConnectorChannelDeps = {
      isManaged: (_ws, platform) => platform === 'wecom',
      getOwnerIds: mock(async () => OWNERS),
      redeemClaimCode: mock(async () => false),
      resolveUnboundTarget: mock(async () => 'sess-transitional'),
      onOwnerMessageAccepted: mock(() => {}),
    }
    const { gateway, sessionManager, handle } = await makeGateway(deps, {
      seedOutbound: [{ messageId: 'srv-legacy-quote', sessionId: 'sess-legacy-quoted' }],
    })

    // Legacy quote: REBINDS (the uninstalled semantics the red-line test pins).
    await handle(makeMsg({ messageId: 'in-lq', text: '引用续聊', replyToMessageId: 'srv-legacy-quote' }))
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-legacy-quoted')
    const rebinding = gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')
    expect(rebinding?.sessionId).toBe('sess-legacy-quoted')
    expect(rebinding?.pinned).toBeUndefined()

    // Legacy binding route.
    gateway.getBindingStore().bind(WS, 'sess-bound', 'wecom', 'ENCRYPTED::owner')
    await handle(makeMsg({ messageId: 'in-lb', text: '普通消息' }))
    expect(sessionManager.sendMessage.mock.calls[1]?.[0]).toBe('sess-bound')
  })

  // ── POO-578 ①A (2026-12-29 用户裁决) 的兜底网：零目标 complete 的引导句 ──
  // 根因修复（onLanded 决策时登记路由）之后生产难自然触达这个分支——路由丢
  // 失而聊天回合标记仍在（TTL 边界歪斜 / 旁路清理）——这里用真实 Gateway 钉住
  // 兜底语义本身：标记在 → 引导句恰一次；标记缺失（桌面回合形态）→ 永远静默。

  /** Poke the EPHEMERAL delivery routes of one session away, keeping the
   * chat-turn bookkeeping (lastChatOrigins / sessionsInChatTurn) intact —
   * the deterministic stand-in for the production zero-target shape. */
  function pokeDeliveryRoutesAway(gateway: MessagingGateway, sessionId: string): void {
    const routes = (gateway as unknown as { deliveryRoutes: Map<string, { sessionId: string }> }).deliveryRoutes
    for (const key of [...routes.keys()]) {
      if (key.startsWith(`${sessionId}|`)) routes.delete(key)
    }
  }

  const UNBOUND_GUIDANCE = '这条回复还没落到具体会话。请先回复上面的数字选择放哪儿，再继续对话。'
  const settle = () => new Promise(resolve => setTimeout(resolve, 30))
  // POO-666 U8: 零目标 complete 现在先走一次 UNBOUND_COMPLETE_RETRY_MS（1.5s）的
  // 重派发，引导句在重派发仍未命中时才发——需要跨过重试窗口的 settle。
  const settleAfterRetry = () => new Promise(resolve => setTimeout(resolve, 1800))

  test('①A 兜底: 落会话登记过标记的零目标 complete → 引导句恰一次（路由重新登记即重新武装）', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 'sess-lost' }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)
    await handle(makeMsg({ messageId: 'in-1', text: '帮我看看这个' }))
    expect(gateway.deliveryRoutesFor('sess-lost')).toHaveLength(1)

    // The route is gone (the deterministic zero-target shape above), the
    // chat-turn marker still armed → the complete may vanish silently →
    // the ONE fixed guidance line goes to the chat origin instead.
    pokeDeliveryRoutesAway(gateway, 'sess-lost')
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-lost' } as never)
    // 首个零目标 complete 先重派发（1.5s）；重派发仍未命中 → 引导句恰一次。
    await settleAfterRetry()
    const guidance = adapter.sends.filter(s => s.text === UNBOUND_GUIDANCE)
    expect(guidance).toHaveLength(1)
    expect(guidance[0]!.channelId).toBe('ENCRYPTED::owner')

    // 每条丢失的回复提示一次 — a repeat stays silent (marker consumed；第二次
    // complete 也先走一轮重派发，跨过窗口后仍静默).
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-lost' } as never)
    await settleAfterRetry()
    expect(adapter.sends.filter(s => s.text === UNBOUND_GUIDANCE)).toHaveLength(1)
  })

  test('①A 兜底: 标记缺失（桌面回合形态）→ 零目标 complete 不发引导句', async () => {
    const deps = makeManagedDeps({
      frontDesk: async () => ({ kind: 'replied', landedSessionId: 'sess-chat' }),
    })
    const { gateway, adapter, handle } = await makeGateway(deps)
    await handle(makeMsg({ messageId: 'in-1', text: '继续部署清单核对' }))
    expect(gateway.deliveryRoutesFor('sess-chat')).toHaveLength(1)

    // The chat turn is CANCELLED: interrupted clears the route AND consumes
    // the in-chat-turn marker (the turn died — nothing may speak for it).
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'interrupted', sessionId: 'sess-chat' } as never)
    await settle()
    expect(gateway.deliveryRoutesFor('sess-chat')).toHaveLength(0)

    // The desktop continuation completes with zero targets → silent (P1-2).
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-chat' } as never)
    await settle()
    expect(adapter.sends.filter(s => s.text === UNBOUND_GUIDANCE)).toHaveLength(0)

    // A session the gateway never landed (no marker, no origin) → silent too.
    gateway.onSessionEvent(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, { type: 'complete', sessionId: 'sess-unknown' } as never)
    await settle()
    expect(adapter.sends.filter(s => s.text === UNBOUND_GUIDANCE)).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// POO-665 U2 — the attachment-bearing front-desk landing ('session' + text
// rides the gateway's sendToSession pipeline), the unsupported-kind
// sentence (one per batch), and the legacy chain's quoteLine composition.
// ---------------------------------------------------------------------------

import { writeFileSync } from 'node:fs'

describe('gateway front-desk POO-665 (media landing + unsupported + quote line)', () => {
  test("'session' + text → sendToSession pipeline: override text + attachments reach sendMessage; delivery route; NO binding", async () => {
    const media = join(dir, 'lark-img-test.png')
    writeFileSync(media, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]))
    const deps = makeManagedDeps({
      frontDesk: async () => ({
        kind: 'session',
        sessionId: 'sess-media',
        text: '引用了：一张图片\n帮我把这张表整理成文档',
      }),
    })
    const { gateway, sessionManager, handle } = await makeGateway(deps)

    await handle(makeMsg({
      messageId: 'in-media',
      text: '帮我把这张表整理成文档',
      quoteLine: '引用了：一张图片',
      attachmentNotes: ['（用户发了一张图片，但没能接收下来，你看不到——如实告诉用户）'],
      attachments: [{ type: 'photo', fileId: 'img_1', fileName: 'lark-img-test.png', localPath: media }],
    }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const call = sessionManager.sendMessage.mock.calls[0] as unknown as Array<unknown>
    expect(call[0]).toBe('sess-media')
    // The decision's composed landing text is what the session receives.
    expect(call[1]).toBe('引用了：一张图片\n帮我把这张表整理成文档')
    // The attachment materialized into sendMessage args 3 (and the delivery
    // route keeps the reply path alive; NO binding row was written).
    expect(((call[2] ?? []) as Array<{ path?: string }>).some((a) => a.path === media)).toBe(true)
    expect(gateway.deliveryRoutesFor('sess-media')).toHaveLength(1)
    expect(gateway.getBindingStore().findByChannel('wecom', 'ENCRYPTED::owner')).toBeUndefined()
  })

  test('unsupported kind: ONE sentence per batch alongside routing; pure unsupported batch answers and stops', async () => {
    const deps = makeManagedDeps({
      frontDesk: async (_ws, _platform, msg) => ({ kind: 'session', sessionId: 'sess-u', text: msg.text }),
    })
    const { adapter, sessionManager, handle } = await makeGateway(deps)

    // Voice WITH text → one sentence + the message still routes.
    await handle(makeMsg({
      messageId: 'in-voice',
      text: '听完这段给我总结',
      attachmentNotes: ['（用户发了一段语音）'],
      attachments: [{ type: 'voice', fileId: 'v_1', error: 'unsupported' }],
    }))
    expect(adapter.sends).toEqual([{ channelId: 'ENCRYPTED::owner', text: '语音我还没法听，发文字、图片或文件给我吧。' }])
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)

    // Sticker only, no text, nothing downloaded → the sentence, NO session.
    adapter.sends.length = 0
    sessionManager.sendMessage.mockClear()
    await handle(makeMsg({
      messageId: 'in-sticker',
      text: '',
      attachments: [{ type: 'sticker', fileId: 's_1', error: 'unsupported' }],
    }))
    expect(adapter.sends).toEqual([{ channelId: 'ENCRYPTED::owner', text: '表情包我还没法看，发文字、图片或文件给我吧。' }])
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
  })

  test('legacy chain (no front desk): quoteLine composes BEFORE the text into sendMessage', async () => {
    const deps: ConnectorChannelDeps = {
      isManaged: (_ws, platform) => platform === 'wecom',
      getOwnerIds: mock(async () => OWNERS),
      redeemClaimCode: mock(async () => false),
      resolveUnboundTarget: mock(async () => 'sess-transitional'),
      onOwnerMessageAccepted: mock(() => {}),
    }
    const { sessionManager, handle } = await makeGateway(deps)
    await handle(makeMsg({
      messageId: 'in-quote-line',
      text: '这个展开说说',
      quoteLine: 'Quoting: the file "报告.pdf"',
    }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[1]).toBe('Quoting: the file "报告.pdf"\n这个展开说说')
  })
})
