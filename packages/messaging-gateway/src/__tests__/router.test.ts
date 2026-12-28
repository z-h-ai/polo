/**
 * Router tests — focused on attachment forwarding.
 *
 * Covers:
 *   - text-only messages forward to sessionManager.sendMessage unchanged
 *     (regression guard for the Phase-3 rewrite).
 *   - POO-552 (U5): attachments with `localPath` go through the pipeline —
 *     with an ingest seam the pair (storedPath FileAttachment, arg 3 +
 *     StoredAttachment, arg 4) is forwarded; without one the LEGACY inline
 *     FileAttachment[] (base64) is forwarded unchanged.
 *   - ingest failure falls back to the legacy inline read + one receipt.
 *   - attachments missing `localPath` are silently dropped.
 *   - caption-less attachments still produce a send with empty text.
 *   - unbound channels fall through to Commands.handle.
 *   - every exit (route success, reject) deletes the adapter tmp file.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { Router } from '../router'
import { BindingStore } from '../binding-store'
import type { Commands } from '../commands'
import type { IncomingMessage, PlatformAdapter } from '../types'

// Minimal 1×1 red PNG — small, valid, triggers image-type detection.
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

let storeDir: string
let fileDir: string

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'router-store-'))
  fileDir = mkdtempSync(join(tmpdir(), 'router-files-'))
})

afterEach(() => {
  rmSync(storeDir, { recursive: true, force: true })
  rmSync(fileDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function writeTinyPng(): string {
  const path = join(fileDir, 'tiny.png')
  writeFileSync(path, Buffer.from(TINY_PNG_B64, 'base64'))
  return path
}

function baseMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    platform: 'telegram',
    channelId: 'chat-1',
    messageId: '1',
    senderId: 'user-1',
    text: 'hello',
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

function makeFakeAdapter(): PlatformAdapter {
  // Only sendText is exercised by Router (for error branch); rest are unused.
  const noop = async () => {
    throw new Error('unused')
  }
  return {
    platform: 'telegram',
    capabilities: {
      messageEditing: true,
      inlineButtons: true,
      maxButtons: 10,
      maxMessageLength: 4096,
      markdown: 'v2',
      webhookSupport: false,
    },
    initialize: noop,
    destroy: noop,
    isConnected: () => true,
    onMessage: () => {},
    onButtonPress: () => {},
    sendText: mock(async () => ({ platform: 'telegram', channelId: 'chat-1', messageId: 'm' })),
    editMessage: noop,
    sendButtons: noop,
    sendTyping: async () => {},
    sendFile: noop,
  } as unknown as PlatformAdapter
}

function makeFakeSessionManager(): { sendMessage: ReturnType<typeof mock> } {
  return { sendMessage: mock(async () => {}) }
}

function makeFakeCommands(): { handle: ReturnType<typeof mock> } {
  return { handle: mock(async () => {}) }
}

function makeRouter(sessionManagerOverride?: unknown, deps?: ConstructorParameters<typeof Router>[4], bindExtra: Array<{ sessionId: string; platform: 'telegram' | 'whatsapp' | 'lark' | 'wechat' | 'wecom'; channelId: string }> = []) {
  const store = new BindingStore(storeDir)
  store.bind('ws1', 'sess-A', 'telegram', 'chat-1')
  for (const extra of bindExtra) store.bind('ws1', extra.sessionId, extra.platform, extra.channelId)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sessionManager: any = sessionManagerOverride ?? makeFakeSessionManager()
  const commands = makeFakeCommands()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const router = new Router(sessionManager as any, store, commands as unknown as Commands, undefined, deps)
  return { router, store, sessionManager, commands }
}

/** A tmp file with the lark adapter prefix, sitting directly in the tmpdir. */
function writeAdapterTmpPng(): string {
  const path = join(realpathSync(tmpdir()), `lark-router-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`)
  writeFileSync(path, Buffer.from(TINY_PNG_B64, 'base64'))
  return path
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Router', () => {
  it('forwards a text-only bound message to sendMessage', async () => {
    const { router, sessionManager } = makeRouter()
    await router.route(makeFakeAdapter(), baseMsg({ text: 'hi there' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const args = sessionManager.sendMessage.mock.calls[0]!
    expect(args[0]).toBe('sess-A') // sessionId
    expect(args[1]).toBe('hi there') // message
    expect(args[2]).toBeUndefined() // fileAttachments
    // POO-565 U5: messaging turns carry the invocation source marker…
    expect(args[4]).toEqual(expect.objectContaining({ invocationSource: 'messaging' }))
  })

  // POO-565 review P1-1: the LEGACY binding route must carry the same
  // planReviewCapable marker as the gateway's managed-platform path — a
  // Telegram/Lark message routed here binds review-capable TRUE (the approval
  // card renders there); WeChat & friends bind FALSE (unattended).
  it('marks Telegram turns planReviewCapable (the approval card renders there)', async () => {
    const { router, sessionManager } = makeRouter()
    await router.route(makeFakeAdapter(), baseMsg({ text: 'hi' }))
    const args = sessionManager.sendMessage.mock.calls[0]!
    expect(args[4]).toEqual({ invocationSource: 'messaging', planReviewCapable: true })
  })

  it('marks Lark turns planReviewCapable', async () => {
    const { router, sessionManager } = makeRouter(undefined, undefined, [
      { sessionId: 'sess-lark', platform: 'lark', channelId: 'chat-lark' },
    ])
    await router.route(makeFakeAdapter(), baseMsg({ text: 'hi', platform: 'lark', channelId: 'chat-lark' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const args = sessionManager.sendMessage.mock.calls[0]!
    expect(args[0]).toBe('sess-lark')
    expect(args[4]).toEqual({ invocationSource: 'messaging', planReviewCapable: true })
  })

  it('leaves WeChat turns planReviewCapable=false (unattended — D17)', async () => {
    const { router, sessionManager } = makeRouter(undefined, undefined, [
      { sessionId: 'sess-wechat', platform: 'wechat', channelId: 'chat-wechat' },
    ])
    await router.route(makeFakeAdapter(), baseMsg({ text: 'hi', platform: 'wechat', channelId: 'chat-wechat' }))
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const args = sessionManager.sendMessage.mock.calls[0]!
    expect(args[0]).toBe('sess-wechat')
    expect(args[4]).toEqual({ invocationSource: 'messaging', planReviewCapable: false })
  })

  it('materializes a localPath attachment into FileAttachment[]', async () => {
    const { router, sessionManager } = makeRouter()
    const pngPath = writeTinyPng()
    await router.route(
      makeFakeAdapter(),
      baseMsg({
        text: 'what is this?',
        attachments: [
          {
            type: 'photo',
            fileId: 'abc',
            fileName: 'my-photo.png',
            mimeType: 'image/png',
            localPath: pngPath,
          },
        ],
      }),
    )
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const args = sessionManager.sendMessage.mock.calls[0]!
    const fileAttachments = args[2] as Array<{
      type: string
      name: string
      base64?: string
    }>
    expect(fileAttachments).toHaveLength(1)
    const first = fileAttachments[0]!
    expect(first.type).toBe('image')
    expect(first.name).toBe('my-photo.png')
    expect(first.base64 && first.base64.length).toBeGreaterThan(0)
  })

  it('drops attachments that have no localPath', async () => {
    const { router, sessionManager } = makeRouter()
    await router.route(
      makeFakeAdapter(),
      baseMsg({
        text: 'x',
        attachments: [{ type: 'photo', fileId: 'abc' }],
      }),
    )
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const args = sessionManager.sendMessage.mock.calls[0]!
    expect(args[2]).toBeUndefined()
    expect(args[3]).toBeUndefined()
  })

  // -----------------------------------------------------------------------
  // POO-552 (U5): the pipeline — ingest pair / fallback / tmp discipline.
  // -----------------------------------------------------------------------

  it('ingest success → storedPath FileAttachment (arg 3) + StoredAttachment (arg 4)', async () => {
    const pngPath = writeTinyPng()
    const storedAttachment = {
      id: 'att-1', type: 'image', name: 'my-photo.png', mimeType: 'image/png',
      size: 70, storedPath: '/store/sess-A/uuid_my-photo.png',
    }
    const sessionManager = {
      sendMessage: mock(async (..._args: unknown[]) => {}),
      ingestInboundChatAttachment: mock(async (..._args: unknown[]) => ({
        ok: true as const,
        fileAttachment: {
          type: 'image', path: storedAttachment.storedPath, name: 'my-photo.png',
          mimeType: 'image/png', size: 70, storedPath: storedAttachment.storedPath,
        },
        storedAttachment,
      })),
    }
    const { router } = makeRouter(sessionManager)
    await router.route(
      makeFakeAdapter(),
      baseMsg({
        text: 'what is this?',
        attachments: [
          { type: 'photo', fileId: 'abc', fileName: 'my-photo.png', mimeType: 'image/png', localPath: pngPath },
        ],
      }),
    )
    expect(sessionManager.ingestInboundChatAttachment).toHaveBeenCalledTimes(1)
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const args = sessionManager.sendMessage.mock.calls[0]!
    const fileAttachments = args[2] as Array<{ storedPath?: string; base64?: string }>
    expect(fileAttachments[0]!.storedPath).toBe(storedAttachment.storedPath)
    expect(fileAttachments[0]!.base64).toBeUndefined() // path-based flow: no base64
    expect(args[3]).toEqual([storedAttachment])
  })

  it('ingest failure → legacy inline fallback + one adapter receipt line', async () => {
    const pngPath = writeTinyPng()
    const sessionManager = {
      sendMessage: mock(async (..._args: unknown[]) => {}),
      ingestInboundChatAttachment: async () => ({ ok: false as const, reason: 'store_failed' }),
    }
    const adapter = makeFakeAdapter()
    const sendTextMock = adapter.sendText as unknown as ReturnType<typeof mock>
    const { router } = makeRouter(sessionManager)
    await router.route(
      adapter,
      baseMsg({
        text: 'x',
        attachments: [{ type: 'photo', fileId: 'abc', fileName: 'my-photo.png', localPath: pngPath }],
      }),
    )
    const args = sessionManager.sendMessage.mock.calls[0]!
    const fileAttachments = args[2] as Array<{ base64?: string }>
    expect(fileAttachments[0]!.base64?.length).toBeGreaterThan(0)
    expect(args[3]).toBeUndefined()
    // One receipt line went back to the chat.
    expect(sendTextMock).toHaveBeenCalledTimes(1)
    expect((sendTextMock.mock.calls[0]![1] as string)).toContain('my-photo.png')
  })

  it('deletes the adapter tmp file on the route-success exit', async () => {
    const tmpPath = writeAdapterTmpPng()
    expect(existsSync(tmpPath)).toBe(true)
    const { router } = makeRouter()
    await router.route(
      makeFakeAdapter(),
      baseMsg({
        text: 'x',
        attachments: [{ type: 'photo', fileId: 'abc', localPath: tmpPath }],
      }),
    )
    expect(existsSync(tmpPath)).toBe(false)
  })

  it('deletes the adapter tmp file on the reject exit', async () => {
    // owner-only workspace + inherit binding → a stranger is rejected.
    const store = new BindingStore(storeDir)
    store.bind('ws1', 'sess-A', 'telegram', 'chat-locked')
    const sessionManager = makeFakeSessionManager()
    const commands = makeFakeCommands()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const router = new Router(sessionManager as any, store, commands as unknown as Commands, undefined, {
      getWorkspaceConfig: () => ({
        enabled: true,
        platforms: {
          telegram: {
            enabled: true,
            accessMode: 'owner-only',
            owners: [{ userId: 'owner-1', addedAt: 0 }],
          },
        },
      }),
    })
    const tmpPath = writeAdapterTmpPng()
    expect(existsSync(tmpPath)).toBe(true)
    await router.route(
      makeFakeAdapter(),
      baseMsg({
        channelId: 'chat-locked',
        senderId: 'stranger-1',
        attachments: [{ type: 'photo', fileId: 'abc', localPath: tmpPath }],
      }),
    )
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(existsSync(tmpPath)).toBe(false)
  })

  it('forwards caption-less attachments with empty text', async () => {
    const { router, sessionManager } = makeRouter()
    const pngPath = writeTinyPng()
    await router.route(
      makeFakeAdapter(),
      baseMsg({
        text: '',
        attachments: [
          { type: 'photo', fileId: 'abc', localPath: pngPath },
        ],
      }),
    )
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const args = sessionManager.sendMessage.mock.calls[0]!
    expect(args[1]).toBe('')
    const fa = args[2] as unknown[]
    expect(fa).toHaveLength(1)
  })

  it('routes unbound channels to Commands.handle', async () => {
    const { router, sessionManager, commands } = makeRouter()
    await router.route(
      makeFakeAdapter(),
      baseMsg({ channelId: 'unbound-channel', text: '/help' }),
    )
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(commands.handle).toHaveBeenCalledTimes(1)
  })

  // -------------------------------------------------------------------------
  // Telegram supergroup forum topics — Phase A
  // -------------------------------------------------------------------------

  it('routes the same chatId + different threadIds to the per-topic session', async () => {
    // Two topics in the same supergroup → two distinct sessions
    const store = new BindingStore(storeDir)
    store.bind('ws1', 'sess-Topic5', 'telegram', '-1001', undefined, undefined, 5)
    store.bind('ws1', 'sess-Topic7', 'telegram', '-1001', undefined, undefined, 7)

    const sessionManager = makeFakeSessionManager()
    const commands = makeFakeCommands()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const router = new Router(sessionManager as any, store, commands as unknown as Commands)
    const adapter = makeFakeAdapter()

    await router.route(adapter, baseMsg({ channelId: '-1001', threadId: 5, text: 'hi from t5' }))
    await router.route(adapter, baseMsg({ channelId: '-1001', threadId: 7, text: 'hi from t7' }))

    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(2)
    expect(sessionManager.sendMessage.mock.calls[0]?.[0]).toBe('sess-Topic5')
    expect(sessionManager.sendMessage.mock.calls[1]?.[0]).toBe('sess-Topic7')
  })

  it('falls through to Commands when message lands in an unbound topic', async () => {
    const store = new BindingStore(storeDir)
    // Only topic 5 is bound; topic 7 inbound has no binding
    store.bind('ws1', 'sess-A', 'telegram', '-1001', undefined, undefined, 5)
    const sessionManager = makeFakeSessionManager()
    const commands = makeFakeCommands()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const router = new Router(sessionManager as any, store, commands as unknown as Commands)

    await router.route(makeFakeAdapter(), baseMsg({ channelId: '-1001', threadId: 7, text: '/help' }))
    expect(sessionManager.sendMessage).not.toHaveBeenCalled()
    expect(commands.handle).toHaveBeenCalledTimes(1)
  })
})
