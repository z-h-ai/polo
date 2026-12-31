/**
 * Gateway ↔ ConnectorChannelDeps integration tests (POO-512/513 U4, §4 U4).
 * Fake sessionManager per router.test.ts discipline. Covers §1.3 裁决序 end
 * to end at the gateway seam:
 *
 *   未托管平台（回归，逐项现状）:
 *     - bound text routes via the Router (sendMessage);
 *     - unbound command is handled by Commands, never routed;
 *     - unbound non-command falls through to Commands.handle's help prompt.
 *   已托管（wechat as the managed platform）:
 *     - stranger: one fixed strangerReply per sender per hour; NO session,
 *       NO commands, NO pending record — even for `/pair` (主人门在斜杠命令前);
 *     - claim: code redeems → claimAccepted + resolveUnboundTarget →
 *       final_only binding + route; wrong code ≡ stranger;
 *     - owner + binding: routes to the bound session; onOwnerMessageAccepted
 *       (and the GatewayOptions.onInbound alias) fire on accepted messages;
 *     - quote continuation: replyToMessageId hitting the outbound log routes
 *       to THAT session and rebinds the channel; a miss falls back;
 *     - resolver null → targetUnavailable, nothing created.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { OutboundLog } from '../outbound-log'
import { MessagingGateway } from '../gateway'
import type { ConnectorChannelDeps, FrontDeskRouteDecision, IncomingMessage, PlatformAdapter } from '../types'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gw-connector-'))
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

const WS = 'ws-u4'

function makeMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    platform: 'wechat',
    channelId: 'peer@im.wechat',
    messageId: 'in-1',
    senderId: 'wx-owner',
    text: 'hello',
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

interface FakeAdapter extends PlatformAdapter {
  sends: Array<{ channelId: string; text: string }>
  /** The inbound handler the gateway wired (one entry after start()). */
  handlers: Array<(m: IncomingMessage) => Promise<void>>
}

function makeFakeAdapter(platform: 'wechat' | 'telegram'): FakeAdapter {
  const sends: Array<{ channelId: string; text: string }> = []
  const handlers: Array<(m: IncomingMessage) => Promise<void>> = []
  const noop = async () => {
    throw new Error('unused')
  }
  // POO-513 审查修复轮 (P1-1): the fake no longer hardwires isConnected:true
  // — it walks the REAL lifecycle (initialize flips the flag) so a
  // registration path that skips initialize() fails these tests the same
  // way the real bridged adapter fails in production.
  let connected = false
  return {
    platform,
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
      return { platform, channelId, messageId: `srv-${sends.length}` }
    }),
    editMessage: noop,
    sendButtons: noop,
    sendTyping: async () => {},
    sendFile: noop,
    sends,
    handlers,
  } as unknown as FakeAdapter
}

function makeFakeSessionManager(): { sendMessage: ReturnType<typeof mock>; getSession: ReturnType<typeof mock> } {
  return {
    sendMessage: mock(async () => {}),
    // Sessions exist by default; the dead-binding tests override per test.
    getSession: mock(async (sessionId: string) => ({ id: sessionId, name: 'S' })),
  }
}

interface ManagedState {
  owners: string[]
  redeemOk: boolean
  resolvedTarget: string | null
}

function makeDeps(state: ManagedState): ConnectorChannelDeps {
  return {
    isManaged: (_ws, platform) => platform === 'wechat',
    getOwnerIds: mock(async () => state.owners),
    redeemClaimCode: mock(async () => state.redeemOk),
    resolveUnboundTarget: mock(async () => state.resolvedTarget),
    onOwnerMessageAccepted: mock(() => {}),
    getMessagingCopy: () => COPY,
  }
}

async function makeGateway(
  deps: ConnectorChannelDeps | undefined,
  opts: { platform?: 'wechat' | 'telegram'; seedOutbound?: Array<{ messageId: string; sessionId: string }>; fastMerge?: boolean } = {},
): Promise<{
  gateway: MessagingGateway
  sessionManager: { sendMessage: ReturnType<typeof mock>; getSession: ReturnType<typeof mock> }
  adapter: FakeAdapter
  deps: ConnectorChannelDeps | undefined
  onInbound: ReturnType<typeof mock>
  handle: (m: IncomingMessage) => Promise<void>
}> {
  // Seed the outbound archive BEFORE gateway construction — the gateway
  // loads it from disk at startup, mirroring a real restart.
  if (opts.seedOutbound) {
    const log = new OutboundLog(dir)
    for (const o of opts.seedOutbound) {
      log.record({ platform: 'wechat', messageId: o.messageId, sessionId: o.sessionId, at: Date.now() })
    }
  }
  const sessionManager = makeFakeSessionManager()
  const onInbound = mock((_ws: string, _p: unknown, _m: IncomingMessage) => {})
  const gateway = new MessagingGateway({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessionManager: sessionManager as any,
    workspaceId: WS,
    storageDir: dir,
    ...(deps ? { connectorChannel: deps } : {}),
    onInbound: onInbound as never,
    // POO-665: tests that push image-only batches (the 10s pair window on
    // defaults) shrink the windows to real milliseconds so the drain face
    // resolves instantly.
    ...(opts.fastMerge ? { merge: { config: { silenceMs: 10, imagePairWaitMs: 20 } } } : {}),
  })
  const adapter = makeFakeAdapter(opts.platform ?? 'wechat')
  // Real lifecycle (P1-1): initialize BEFORE registration, exactly like the
  // registry's registration path does.
  await adapter.initialize({})
  gateway.registerAdapter(adapter)
  await gateway.start()
  expect(adapter.handlers).toHaveLength(1)
  // POO-665: owner messages now pass the merge layer — the test face drains
  // it so `await handle()` keeps the route-completed semantics (生产路径不
  // 等待；strangers never enter the layer, so their drain is a no-op).
  const rawHandle = adapter.handlers[0]!
  const handle = async (m: IncomingMessage): Promise<void> => {
    await rawHandle(m)
    await gateway.drainInboundMerge()
  }
  return { gateway, sessionManager, adapter, deps, onInbound, handle }
}

describe('未托管平台回归（connectorChannel 在场但平台不受管）', () => {
  it('bound text routes via the Router; owner callbacks never fire', async () => {
    const deps = makeDeps({ owners: [], redeemOk: false, resolvedTarget: null })
    const { gateway, sessionManager, adapter, onInbound, handle } = await makeGateway(deps, { platform: 'telegram' })
    gateway.getBindingStore().bind(WS, 'sess-A', 'telegram', 'chat-1')
    const onAccepted = deps.onOwnerMessageAccepted as ReturnType<typeof mock>

    await handle(makeMsg({ platform: 'telegram', channelId: 'chat-1', text: 'hi' }))

    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-A')
    expect(adapter.sends).toHaveLength(0)
    expect(onAccepted).not.toHaveBeenCalled()
    expect(onInbound).not.toHaveBeenCalled()
  })

  it('unbound command goes to Commands; unbound non-command falls through to Commands.handle', async () => {
    const deps = makeDeps({ owners: [], redeemOk: false, resolvedTarget: null })
    const { sessionManager, adapter, handle } = await makeGateway(deps, { platform: 'telegram' })

    // A command on an unbound UNMANAGED channel: handleCommand handles it
    // (help listing) and the router is never reached.
    await handle(makeMsg({ platform: 'telegram', channelId: 'chat-cmd', text: '/help' }))
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(adapter.sends.some((s) => s.text.includes('/new'))).toBe(true)

    // Non-command free text: router.route → unbound → commands.handle → the
    // "No session bound" help prompt (legacy behavior, unchanged).
    adapter.sends.length = 0
    await handle(makeMsg({ platform: 'telegram', channelId: 'chat-free', text: 'hello there' }))
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(adapter.sends.some((s) => s.text.includes('No session bound'))).toBe(true)
  })
})

describe('已托管平台（wechat）：主人门与路由', () => {
  it('owner + binding → routes to the bound session; accepted callbacks fire; peer is stranger', async () => {
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: 'sess-B' })
    const { gateway, sessionManager, adapter, onInbound, handle } = await makeGateway(deps)
    gateway.getBindingStore().bind(WS, 'sess-A', 'wechat', 'peer@im.wechat')
    const onAccepted = deps.onOwnerMessageAccepted as ReturnType<typeof mock>

    await handle(makeMsg({ text: '查一下进度' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-A')
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(onInbound).toHaveBeenCalledTimes(1)
    // The fixed copy never leaks into an owner's bound chat.
    expect(adapter.sends).toHaveLength(0)

    // An unclaimed peer on the SAME platform is a stranger — one fixed
    // reply, no routing, no callbacks.
    await handle(makeMsg({ senderId: 'wx-stranger', text: 'hello' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sends).toEqual([{ channelId: 'peer@im.wechat', text: COPY.strangerReply }])
    expect(onAccepted).toHaveBeenCalledTimes(1)
  })

  it('stranger: 固定回复 + 1h 冷却 + /pair 不可达（主人门在斜杠命令前）', async () => {
    const deps = makeDeps({ owners: [], redeemOk: false, resolvedTarget: null })
    const { sessionManager, adapter, handle } = await makeGateway(deps)

    // A slash command from a stranger must NOT reach Commands — the reply is
    // the stranger sentence, and nothing executes.
    await handle(makeMsg({ senderId: 'wx-s', text: '/pair 123456' }))
    expect(adapter.sends).toEqual([{ channelId: 'peer@im.wechat', text: COPY.strangerReply }])
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()

    // Second stranger text within the hour: silent (cooldown).
    await handle(makeMsg({ senderId: 'wx-s', text: 'again' }))
    expect(adapter.sends).toHaveLength(1)

    // A different sender gets their own first reply.
    await handle(makeMsg({ senderId: 'wx-t', text: 'hi' }))
    expect(adapter.sends).toHaveLength(2)
  })

  it('claim: 码对 → 认主回复；消息本身不路由（P2-4）但首条标志仍落（认主即首条）', async () => {
    const deps = makeDeps({ owners: [], redeemOk: true, resolvedTarget: 'sess-transitional' })
    const { gateway, sessionManager, adapter, handle } = await makeGateway(deps)
    const redeem = deps.redeemClaimCode as ReturnType<typeof mock>
    const resolve = deps.resolveUnboundTarget as ReturnType<typeof mock>
    const onAccepted = deps.onOwnerMessageAccepted as ReturnType<typeof mock>

    await handle(makeMsg({ senderId: 'wx-new-owner', text: '246810' }))

    expect(redeem).toHaveBeenCalledTimes(1)
    expect(redeem.mock.calls[0]?.[3]).toBe('246810')
    expect(adapter.sends).toEqual([{ channelId: 'peer@im.wechat', text: COPY.claimAccepted }])
    // P2-4（审查修复轮）: the claim message is a CONTROL message — the bare
    // 6-digit code never routes into a session and never creates a binding.
    expect(resolve).not.toHaveBeenCalled()
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(gateway.getBindingStore().findByChannel('wechat', 'peer@im.wechat')).toBeUndefined()
    // PAGE-03 timing unchanged: 认主即首条 — the stamp fired BEFORE the return.
    expect(onAccepted).toHaveBeenCalledTimes(1)

    // The /claim COMMAND form behaves the same: accepted, never routed, and
    // it must not fall through to Commands' help prompt.
    adapter.sends.length = 0
    redeem.mockClear()
    await handle(makeMsg({ messageId: 'in-claim-cmd', senderId: 'wx-second-owner', text: '/claim 135790' }))
    expect(redeem).toHaveBeenCalledTimes(1)
    expect(adapter.sends).toEqual([{ channelId: 'peer@im.wechat', text: COPY.claimAccepted }])
    expect(adapter.sends.some((s) => s.text.includes('/new'))).toBe(false)
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
  })

  it('wrong code ≡ stranger (同一句固定回复、同一冷却)', async () => {
    const deps = makeDeps({ owners: [], redeemOk: false, resolvedTarget: null })
    const { gateway, sessionManager, adapter, handle } = await makeGateway(deps)

    await handle(makeMsg({ senderId: 'wx-s', text: '/claim 999999' }))
    expect(adapter.sends).toEqual([{ channelId: 'peer@im.wechat', text: COPY.strangerReply }])
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(gateway.getBindingStore().findByChannel('wechat', 'peer@im.wechat')).toBeUndefined()
  })

  it('引用续聊：replyToMessageId 命中出站留档 → 路由到那条所属会话并改绑', async () => {
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: null })
    const { gateway, sessionManager, handle } = await makeGateway(deps, {
      seedOutbound: [{ messageId: 'srv-quote-1', sessionId: 'sess-quoted' }],
    })
    gateway.getBindingStore().bind(WS, 'sess-A', 'wechat', 'peer@im.wechat')

    await handle(makeMsg({ text: '这条里说的再展开下', replyToMessageId: 'srv-quote-1' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-quoted')
    // The channel was REBOUND to the quoted session.
    expect(gateway.getBindingStore().findByChannel('wechat', 'peer@im.wechat')?.sessionId).toBe('sess-quoted')

    // A quote MISS falls back to the (new) binding.
    sessionManager.sendMessage.mockClear()
    await handle(makeMsg({ messageId: 'in-2', text: '普通消息', replyToMessageId: 'srv-unknown' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-quoted')
  })

  it('解析器 null → targetUnavailable，不建会话不建绑', async () => {
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: null })
    const { gateway, sessionManager, adapter, handle } = await makeGateway(deps)

    await handle(makeMsg({ text: '现在能开工吗' }))
    expect(adapter.sends).toEqual([{ channelId: 'peer@im.wechat', text: COPY.targetUnavailable }])
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(gateway.getBindingStore().findByChannel('wechat', 'peer@im.wechat')).toBeUndefined()
  })

  it('无绑定 + 斜杠命令：commands.handle 路径照旧可达（主人已过门）', async () => {
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: null })
    const { gateway, sessionManager, adapter, handle } = await makeGateway(deps)

    await handle(makeMsg({ text: '/help' }))
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    // The owner passed the gate, so Commands answered with the help listing.
    expect(adapter.sends.some((s) => s.text.includes('/new'))).toBe(true)
    // No binding was created by /help.
    expect(gateway.getBindingStore().findByChannel('wechat', 'peer@im.wechat')).toBeUndefined()
  })

  it('setConnectorChannelDeps 可运行时接管：接管前走旧链路，接管后走主人门', async () => {
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: 'sess-B' })
    const { gateway, sessionManager, adapter, handle } = await makeGateway(undefined)

    // Before takeover: unmanaged → legacy chain (unbound text → Commands help).
    await handle(makeMsg({ text: 'hello' }))
    expect(adapter.sends.some((s) => s.text.includes('No session bound'))).toBe(true)
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()

    // Takeover.
    gateway.setConnectorChannelDeps(deps)
    adapter.sends.length = 0
    await handle(makeMsg({ text: 'hello' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-B')
  })

  it('P2-5 死绑定恢复：绑定会话被删 → 解绑并重新走解析器建新会话', async () => {
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: 'sess-fresh' })
    const { gateway, sessionManager, handle } = await makeGateway(deps)
    gateway.getBindingStore().bind(WS, 'sess-dead', 'wechat', 'peer@im.wechat')
    // The bound session was DELETED on the desktop.
    ;(sessionManager.getSession as ReturnType<typeof mock>).mockImplementation(async () => null)

    await handle(makeMsg({ text: '现在还能开工吗' }))

    // The dead binding was unbound and the message went through the
    // transitional resolver into a FRESH session (not swallowed forever).
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-fresh')
    const rebinding = gateway.getBindingStore().findByChannel('wechat', 'peer@im.wechat')
    expect(rebinding?.sessionId).toBe('sess-fresh')
    expect(rebinding?.config.responseMode).toBe('final_only')
  })

  it('P2-5: 绑定在场时 /unbind 仍可达（死绑定脱困出口）', async () => {
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: null })
    const { gateway, sessionManager, adapter, handle } = await makeGateway(deps)
    gateway.getBindingStore().bind(WS, 'sess-stuck', 'wechat', 'peer@im.wechat')

    await handle(makeMsg({ text: '/unbind' }))

    // The command ran BEFORE the binding consult: the binding is gone and
    // the channel got the unbind confirmation — not the bound session's
    // traffic, and no resolver fallback for a command.
    expect(gateway.getBindingStore().findByChannel('wechat', 'peer@im.wechat')).toBeUndefined()
    expect(adapter.sends.length).toBeGreaterThan(0)
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
  })

  it('N5: 斜杠开头的非命令文本仍进会话（handleCommand 未命中回落路由）', async () => {
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: 'sess-b' })
    const { gateway, sessionManager, handle } = await makeGateway(deps)
    gateway.getBindingStore().bind(WS, 'sess-live', 'wechat', 'peer@im.wechat')

    await handle(makeMsg({ text: '/api/v1/users 这个接口怎么设计' }))

    // handleCommand answered false (unknown command) → the text routed to
    // the LIVE binding like any other message.
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-live')
    // The unbound variant routes through the transitional resolver instead.
    sessionManager.sendMessage.mockClear()
    await handle(makeMsg({ messageId: 'in-n5-2', channelId: 'other-peer', text: '/etc/hosts 里 localhost 指向哪' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-b')
  })
})

// ---------------------------------------------------------------------------
// POO-665 U2 — the merge layer's position guarantees: strangers / claim
// codes never enter a window; owner messages DO (and dispatch with the full
// batch's messageIds); the PAGE-03 flag fires per RAW message, not per batch.
// ---------------------------------------------------------------------------

import { writeFileSync } from 'node:fs'

describe('managed platform merge layer (POO-665)', () => {
  function pendingKeys(gateway: MessagingGateway): string[] {
    return (gateway as unknown as { inboundMerge: { pendingKeys(): string[] } }).inboundMerge.pendingKeys()
  }

  it('stranger / claim-code messages never enter a merge window (owner gate BEFORE the layer)', async () => {
    const deps = makeDeps({ owners: [], redeemOk: true, resolvedTarget: 'sess-x' })
    const { gateway, adapter, sessionManager, handle } = await makeGateway(deps)

    await handle(makeMsg({ senderId: 'wx-s', text: '/claim 123456' }))
    await handle(makeMsg({ senderId: 'wx-t', text: '你好' }))
    // No window pending, nothing dispatched into a session.
    expect(pendingKeys(gateway)).toHaveLength(0)
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(adapter.sends.some((s) => s.text.includes('认主成功'))).toBe(true)
    expect(adapter.sends.some((s) => s.text === COPY.strangerReply)).toBe(true)
  })

  it('owner message enters the window (合并层在认主之后) and dispatches with merged.messageIds; 首条标志 fires per RAW message', async () => {
    const fdMsgs: IncomingMessage[] = []
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: null })
    const withDesk: ConnectorChannelDeps = {
      ...deps,
      routeWithFrontDesk: mock(async (_ws, _p, msg, _ctx): Promise<FrontDeskRouteDecision> => {
        fdMsgs.push(msg)
        return { kind: 'session', sessionId: 'sess-merged' }
      }),
    }
    const { gateway, sessionManager, handle, onInbound } = await makeGateway(withDesk)

    // Burst of two, admitted WITHOUT draining in between: both handle()
    // calls kick off synchronously, so both admissions land inside the same
    // window before the first drain resolves.
    const h1 = handle(makeMsg({ messageId: 'om-1', text: '帮我把这段话翻译成英文' }))
    const h2 = handle(makeMsg({ messageId: 'om-2', text: '顺便看看今天的天气' }))
    await h1
    await h2

    // ONE merged batch reached the route with BOTH ids; the PAGE-03 flag
    // fired TWICE (per raw message — the batch head carries only om-2).
    expect(fdMsgs).toHaveLength(1)
    expect(fdMsgs[0]!.merged?.messageIds).toEqual(['om-1', 'om-2'])
    expect(fdMsgs[0]!.text).toBe('帮我把这段话翻译成英文\n顺便看看今天的天气')
    expect(onInbound).toHaveBeenCalledTimes(2)
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    expect(pendingKeys(gateway)).toHaveLength(0)
  })

  it('the merge layer rides the DEFAULT windows unless GatewayOptions.merge shrinks them; attachments survive the batch (e2e shape)', async () => {
    const media = join(dir, 'lark-img-pipe.png')
    writeFileSync(media, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]))
    const deps = makeDeps({ owners: ['wx-owner'], redeemOk: false, resolvedTarget: 'sess-media' })
    const { sessionManager, handle } = await makeGateway(deps, { fastMerge: true })
    await handle(makeMsg({
      messageId: 'om-img',
      text: '',
      attachments: [{ type: 'photo', fileId: 'img_p', fileName: 'lark-img-pipe.png', localPath: media }],
    }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const call = sessionManager.sendMessage.mock.calls[0] as unknown as Array<unknown>
    expect(call[0]).toBe('sess-media')
    expect(((call[2] ?? []) as Array<{ path?: string }>).some((a) => a.path === media)).toBe(true)
  })
})
