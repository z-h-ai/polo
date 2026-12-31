/**
 * POO-552 (U5) — the managed-platform inbound media path (阶段二
 * sendToSession) against the pipeline, mirroring the gateway-front-desk
 * harness:
 *
 *   - ingest success → sendMessage carries the storedPath pair (arg 3 + 4),
 *     the adapter tmp file is deleted, and the archive receipt rides BOTH
 *     the adapter send and the outbound log (易错清单 11);
 *   - ingest failure → legacy inline fallback + the ingestFailed line;
 *   - a routed-then-failed sendMessage still deletes the tmp file.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'
import { MessagingGateway } from '../gateway'
import { OutboundLog } from '../outbound-log'
import type {
  ConnectorChannelDeps,
  FrontDeskRouteDecision,
  IncomingMessage,
  PlatformAdapter,
} from '../types'

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gw-att-pipeline-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const WS = 'ws-media'

function writeAdapterTmpPng(): string {
  const path = join(realpathSync(tmpdir()), `lark-gw-media-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`)
  writeFileSync(path, Buffer.from(TINY_PNG_B64, 'base64'))
  return path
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

function makeManagedDeps(): ConnectorChannelDeps {
  return {
    isManaged: (_ws, platform) => platform === 'wecom',
    getOwnerIds: mock(async () => OWNERS),
    redeemClaimCode: mock(async () => false),
    resolveUnboundTarget: mock(async () => null),
    onOwnerMessageAccepted: mock(() => {}),
    routeWithFrontDesk: mock(async (): Promise<FrontDeskRouteDecision> => ({
      kind: 'session',
      sessionId: 'sess-media',
    })),
  }
}

async function makeGateway(sessionManager: unknown) {
  const gateway = new MessagingGateway({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sessionManager: sessionManager as any,
    workspaceId: WS,
    storageDir: dir,
    connectorChannel: makeManagedDeps(),
  })
  const adapter = makeFakeWecomAdapter()
  await adapter.initialize({})
  gateway.registerAdapter(adapter)
  await gateway.start()
  expect(adapter.handlers).toHaveLength(1)
  // POO-665: the merge layer's test-side drain (route-completed semantics).
  const rawHandle = adapter.handlers[0]!
  return {
    adapter,
    handle: async (m: Parameters<typeof rawHandle>[0]) => {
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
    text: '看这份文件',
    timestamp: Date.now(),
    raw: {},
    ...overrides,
  }
}

function mediaMsg(tmpPath: string): IncomingMessage {
  return makeMsg({
    attachments: [
      { type: 'document', fileId: 'f-1', fileName: 'brief.png', mimeType: 'image/png', localPath: tmpPath },
    ],
  })
}

describe('managed-platform inbound media (POO-552 U5)', () => {
  it('ingest success → storedPath pair, tmp deleted, archive receipt sent AND recorded', async () => {
    const tmpPath = writeAdapterTmpPng()
    expect(existsSync(tmpPath)).toBe(true)
    const storedAttachment = {
      id: 'att-1', type: 'image', name: 'brief.png', mimeType: 'image/png',
      size: 70, storedPath: '/store/sess-media/uuid_brief.png',
      originalPath: '/store/sess-media/uuid_orig_brief.png',
    }
    const sessionManager = {
      sendMessage: mock(async (..._args: unknown[]) => {}),
      ingestInboundChatAttachment: mock(async () => ({
        ok: true as const,
        fileAttachment: {
          type: 'image', path: storedAttachment.storedPath, name: 'brief.png',
          mimeType: 'image/png', size: 70, storedPath: storedAttachment.storedPath,
        },
        storedAttachment,
      })),
      archiveSessionAttachment: mock(async (..._args: unknown[]) => ({
        status: 'archived' as const, assetId: 'asset-9', version: 1,
        name: 'brief.png', projectName: '部署项目',
      })),
    }
    const { handle, adapter } = await makeGateway(sessionManager)

    await handle(mediaMsg(tmpPath))

    // Pair rode the send (arg 3 storedPath no base64, arg 4 the stored).
    expect(sessionManager.sendMessage).toHaveBeenCalledTimes(1)
    const args = sessionManager.sendMessage.mock.calls[0]!
    const fileAttachments = args[2] as Array<{ storedPath?: string; base64?: string }>
    expect(fileAttachments[0]!.storedPath).toBe(storedAttachment.storedPath)
    expect(fileAttachments[0]!.base64).toBeUndefined()
    expect(args[3]).toEqual([storedAttachment])
    // 易错 8: the archive runs AFTER sendMessage resolved — archive got the
    // unresized original (originalPath ?? storedPath).
    expect(sessionManager.archiveSessionAttachment).toHaveBeenCalledTimes(1)
    const archiveCall = sessionManager.archiveSessionAttachment.mock.calls[0]![0] as Record<string, unknown>
    expect(archiveCall.storedPath).toBe(storedAttachment.originalPath)
    expect(archiveCall.sessionId).toBe('sess-media')

    // Tmp discipline: the adapter file is gone after the route.
    expect(existsSync(tmpPath)).toBe(false)

    // The receipt went back to the chat AND into the outbound log.
    await new Promise((r) => setTimeout(r, 20))
    expect(adapter.sends.some((s) => s.text.includes('brief.png') && s.text.includes('部署项目'))).toBe(true)
    const receiptMessageId = `srv-${adapter.sends.length}`
    const hit = new OutboundLog(dir).findByMessage('wecom', receiptMessageId)
    expect(hit?.sessionId).toBe('sess-media')
  })

  it('ingest failure → legacy inline fallback + the ingestFailed receipt', async () => {
    const tmpPath = writeAdapterTmpPng()
    const sessionManager = {
      sendMessage: mock(async (..._args: unknown[]) => {}),
      ingestInboundChatAttachment: mock(async () => ({ ok: false as const, reason: 'store_failed' })),
    }
    const { handle, adapter } = await makeGateway(sessionManager)

    await handle(mediaMsg(tmpPath))

    const args = sessionManager.sendMessage.mock.calls[0]!
    const fileAttachments = args[2] as Array<{ base64?: string }>
    expect(fileAttachments[0]!.base64?.length).toBeGreaterThan(0)
    expect(args[3]).toBeUndefined()
    expect(adapter.sends.some((s) => s.text.includes('brief.png'))).toBe(true)
    expect(existsSync(tmpPath)).toBe(false)
  })

  it('a failing sendMessage still deletes the adapter tmp file', async () => {
    const tmpPath = writeAdapterTmpPng()
    const sessionManager = {
      sendMessage: mock(async (..._args: unknown[]) => {
        throw new Error('session exploded')
      }),
      ingestInboundChatAttachment: mock(async () => ({
        ok: true as const,
        fileAttachment: {
          type: 'image', path: '/store/x.png', name: 'brief.png',
          mimeType: 'image/png', size: 70, storedPath: '/store/x.png',
        },
        storedAttachment: {
          id: 'att-2', type: 'image', name: 'brief.png', mimeType: 'image/png',
          size: 70, storedPath: '/store/x.png',
        },
      })),
    }
    const { handle } = await makeGateway(sessionManager)
    await handle(mediaMsg(tmpPath))
    expect(existsSync(tmpPath)).toBe(false)
  })
})
