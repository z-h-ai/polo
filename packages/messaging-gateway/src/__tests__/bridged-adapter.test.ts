/**
 * BridgedAdapter unit tests (POO-513 U4):
 *   - capability contract: text-only, no editing, no buttons, 4000-char cap;
 *   - sendText delegates to the injected function and returns the platform
 *     message id (the quote-reply routing key);
 *   - everything the bridge cannot do throws honestly;
 *   - lifecycle: initialize → connected, destroy → disconnected.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BridgedAdapter } from '../adapters/bridged/index'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bridged-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('BridgedAdapter', () => {
  it('declares the text-only capability contract', () => {
    const adapter = new BridgedAdapter({ platform: 'wechat', sendText: async () => ({ messageId: 'm' }) })
    expect(adapter.capabilities.messageEditing).toBe(false)
    expect(adapter.capabilities.inlineButtons).toBe(false)
    expect(adapter.capabilities.maxButtons).toBe(0)
    expect(adapter.capabilities.maxMessageLength).toBe(4000)
    expect(adapter.platform).toBe('wechat')
  })

  it('POO-495/514 V1: outboundLinks is opt-in — absent by default, true when configured', () => {
    const plain = new BridgedAdapter({ platform: 'lark', sendText: async () => ({ messageId: 'm' }) })
    expect(plain.capabilities.outboundLinks).toBeUndefined()
    expect(plain.capabilities.outboundLinks === true).toBe(false)

    const linked = new BridgedAdapter({
      platform: 'lark',
      sendText: async () => ({ messageId: 'm' }),
      outboundLinks: true,
    })
    expect(linked.capabilities.outboundLinks).toBe(true)
  })

  it('sendText delegates to the injected function and returns its message id', async () => {
    const delivered: Array<{ channelId: string; text: string }> = []
    const adapter = new BridgedAdapter({
      platform: 'lark',
      sendText: mock(async (channelId: string, text: string) => {
        delivered.push({ channelId, text })
        return { messageId: `srv-${delivered.length}` }
      }),
    })
    await adapter.initialize({})
    const sent = await adapter.sendText('ou_owner', '你好， Polo 已连上。')
    expect(delivered).toEqual([{ channelId: 'ou_owner', text: '你好， Polo 已连上。' }])
    expect(sent).toEqual({ platform: 'lark', channelId: 'ou_owner', messageId: 'srv-1' })
    expect(adapter.isConnected()).toBe(true)
  })

  it('propagates delivery failures to the caller (renderer handles retry/logging)', async () => {
    const adapter = new BridgedAdapter({
      platform: 'wechat',
      sendText: async () => {
        throw new Error('bridge down')
      },
    })
    await adapter.initialize({})
    expect(adapter.sendText('peer', 'x')).rejects.toThrow('bridge down')
  })

  it('throws honestly on edit / buttons / file — the renderer must degrade first', async () => {
    const adapter = new BridgedAdapter({ platform: 'wechat', sendText: async () => ({ messageId: 'm' }) })
    await adapter.initialize({})
    expect(adapter.editMessage('c', 'm', 'x')).rejects.toThrow('not supported')
    expect(adapter.sendButtons('c', 'x', [{ id: 'a', label: 'A' }])).rejects.toThrow('not supported')
    expect(adapter.sendFile('c', Buffer.alloc(1), 'f.bin')).rejects.toThrow('not supported')
  })

  it('lifecycle: initialize → connected; destroy → disconnected; double init is a no-op', async () => {
    const adapter = new BridgedAdapter({ platform: 'lark', sendText: async () => ({ messageId: 'm' }) })
    expect(adapter.isConnected()).toBe(false)
    await adapter.initialize({})
    expect(adapter.isConnected()).toBe(true)
    // 幂等无害（P1-1 修复轮裁定）: the registry initializes again on the
    // production registration path — the second call must not throw.
    await adapter.initialize({})
    expect(adapter.isConnected()).toBe(true)
    await adapter.destroy()
    expect(adapter.isConnected()).toBe(false)
  })

  it('rejects construction without platform or delegate', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => new BridgedAdapter({} as any)).toThrow()
    expect(() => new BridgedAdapter({ platform: 'wechat', sendText: undefined as never })).toThrow()
  })

  it('P1-1 回归：生产注册路径（registry.registerExternalAdapter）→ 会话事件回复送达', async () => {
    // The reviewer's repro (/tmp/poo512-review/repro/repro-bridged.ts): an
    // external adapter registered WITHOUT initialize() reported
    // isConnected()=false and the gateway's session fan-out dropped every
    // outbound reply — the owner's 会话回复 never reached Feishu. The
    // registration path must initialize (the registry does it now).
    const { MessagingGatewayRegistry } = await import('../registry')
    const delivered: Array<{ channelId: string; text: string }> = []
    const adapter = new BridgedAdapter({
      platform: 'lark',
      sendText: async (channelId, text) => {
        delivered.push({ channelId, text })
        return { messageId: `srv-${delivered.length}` }
      },
    })
    const registry = new MessagingGatewayRegistry({
      sessionManager: { sendMessage: async () => {} } as never,
      credentialManager: { get: async () => null, set: async () => {}, delete: async () => {} } as never,
      getMessagingDir: () => dir,
      logger: { info() {}, warn() {}, error() {}, debug() {}, child() { return this } } as never,
    })
    await registry.registerExternalAdapter('ws-p11', adapter)
    // The registration path flipped the adapter live.
    expect(adapter.isConnected()).toBe(true)

    // A final_only session completes for the bound channel → the reply rides
    // the bridged adapter to Feishu (FCHAT-01's outbound leg).
    const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
    const state = (registry as unknown as { workspaces: Map<string, { gateway: import('../gateway').MessagingGateway }> }).workspaces.get('ws-p11')!
    state.gateway.getBindingStore().bind('ws-p11', 'sess-1', 'lark', 'ou_owner', undefined, { responseMode: 'final_only' })
    const target = { to: 'workspace' as const, workspaceId: 'ws-p11' }
    registry.onSessionEvent(RPC_CHANNELS.sessions.EVENT, target, { type: 'text_complete', sessionId: 'sess-1', text: '这是 Polo 的回复', isIntermediate: false })
    registry.onSessionEvent(RPC_CHANNELS.sessions.EVENT, target, { type: 'complete', sessionId: 'sess-1' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(delivered).toEqual([{ channelId: 'ou_owner', text: '这是 Polo 的回复' }])
  })
})

// ---------------------------------------------------------------------------
// POO-664 U3: the processingFeedback capability passthrough — absent by
// default (the 企微 空实现位), exposed verbatim when the host supplies one.
// ---------------------------------------------------------------------------
describe('BridgedAdapter processingFeedback (POO-664)', () => {
  it('absent by default — the coordinator treats the platform as 无表现', () => {
    const adapter = new BridgedAdapter({ platform: 'wecom', sendText: async () => ({ messageId: 'm' }) })
    expect(adapter.processingFeedback).toBeUndefined()
  })

  it('exposes the host-supplied surface verbatim', async () => {
    const calls: string[] = []
    const adapter = new BridgedAdapter({
      platform: 'lark',
      sendText: async () => ({ messageId: 'm' }),
      processingFeedback: {
        start: async () => { calls.push('start') },
        finish: async () => { calls.push('finish') },
      },
    })
    expect(adapter.processingFeedback).toBeDefined()
    await adapter.processingFeedback!.start([{ channelId: 'ou', messageId: 'om' }])
    await adapter.processingFeedback!.finish([{ channelId: 'ou', messageId: 'om' }], { kind: 'succeeded' })
    expect(calls).toEqual(['start', 'finish'])
  })
})

// ---------------------------------------------------------------------------
// POO-665 U4 — the media capability surface: a sendFile delegate declares
// outbound media (inbound list opt-in); without it the surface is unchanged
// and sendFile keeps throwing honestly.
// ---------------------------------------------------------------------------

describe('BridgedAdapter media (POO-665 U4)', () => {
  it('no sendFile delegate → capability surface unchanged, sendFile still throws', () => {
    const adapter = new BridgedAdapter({ platform: 'lark', sendText: async () => ({ messageId: 'm' }) })
    expect(adapter.capabilities.media).toBeUndefined()
    expect(adapter.sendFile('ou', Buffer.from('x'), 'a.png')).rejects.toThrow('file send not supported')
  })

  it('with sendFile → media capability declared (inbound list opt-in), delegation returns SentMessage', async () => {
    const files: Array<{ channelId: string; filename: string; caption?: string; bytes: number }> = []
    const adapter = new BridgedAdapter({
      platform: 'lark',
      sendText: async () => ({ messageId: 'm' }),
      sendFile: async (channelId, file, filename, caption) => {
        files.push({ channelId, filename, ...(caption !== undefined ? { caption } : {}), bytes: file.length })
        return { messageId: 'file-1' }
      },
      inboundMedia: ['photo', 'document'],
    })
    expect(adapter.capabilities.media).toEqual({ inbound: ['photo', 'document'], outboundImage: true, outboundFile: true })
    const sent = await adapter.sendFile('ou_owner', Buffer.alloc(10, 1), '报告.xlsx', '给你')
    expect(sent).toEqual({ platform: 'lark', channelId: 'ou_owner', messageId: 'file-1' })
    expect(files).toEqual([{ channelId: 'ou_owner', filename: '报告.xlsx', caption: '给你', bytes: 10 }])
    // inboundMedia defaults to [] when absent.
    const noInbound = new BridgedAdapter({
      platform: 'lark',
      sendText: async () => ({ messageId: 'm' }),
      sendFile: async () => ({ messageId: 'f' }),
    })
    expect(noInbound.capabilities.media).toEqual({ inbound: [], outboundImage: true, outboundFile: true })
  })
})
