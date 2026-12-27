/**
 * MessagingGatewayRegistry.bindAutomationSession tests
 *
 * Covers the glue between the automation flow and Phase A's topic infra:
 *   - invalid-name (empty / whitespace / >128 chars)
 *   - no-supergroup (no supergroup paired)
 *   - no-adapter (supergroup paired but Telegram adapter not registered)
 *   - topic-create-failed (createForumTopic throws)
 *   - success path: creates topic, persists binding, returns reused=false
 *   - second success: reused=true, no second createForumTopic call
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type {
  CredentialManager,
} from '@polo-ai/shared/credentials'
import type { ISessionManager } from '@polo-ai/server-core/handlers'

import { MessagingGatewayRegistry } from '../registry'
import type { TelegramChatInfo } from '../adapters/telegram/index'
import type { ConnectorChannelDeps, PlatformAdapter, PlatformType } from '../types'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reg-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function makeStubSessionManager(): ISessionManager {
  return {
    setAutomationBinder: () => {},
  } as unknown as ISessionManager
}

function makeStubCredentialManager(): CredentialManager {
  return {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
  } as unknown as CredentialManager
}

interface FakeAdapterOptions {
  shouldFailCreate?: boolean
  failMessage?: string
  /** Override the result of `getChatInfo`. Defaults to a forum supergroup. */
  chatInfo?: TelegramChatInfo | null
}

function makeFakeTelegramAdapter(opts: FakeAdapterOptions = {}): {
  adapter: PlatformAdapter
  createCalls: Array<{ chatId: string; name: string }>
} {
  const createCalls: Array<{ chatId: string; name: string }> = []
  let nextThreadId = 100

  const defaultChatInfo: TelegramChatInfo = {
    type: 'supergroup',
    isForum: true,
    title: 'Test Forum SG',
  }

  const adapter: PlatformAdapter = {
    platform: 'telegram' as PlatformType,
    capabilities: {} as PlatformAdapter['capabilities'],
    initialize: async () => {},
    destroy: async () => {},
    isConnected: () => true,
    onMessage: () => {},
    onButtonPress: () => {},
    sendText: async () => ({ messageId: '1' }),
    editMessage: async () => {},
    sendButtons: async () => ({ messageId: '1' }),
    sendTyping: async () => {},
    sendFile: async () => ({ messageId: '1' }),
    createForumTopic: async (chatId: string, name: string) => {
      createCalls.push({ chatId, name })
      if (opts.shouldFailCreate) {
        throw new Error(opts.failMessage ?? 'permission denied')
      }
      return { threadId: nextThreadId++, name }
    },
    getChatInfo: async () =>
      opts.chatInfo === null ? null : opts.chatInfo ?? defaultChatInfo,
    setAcceptedSupergroupChatId: () => {},
  } as unknown as PlatformAdapter

  return { adapter, createCalls }
}

interface Harness {
  registry: MessagingGatewayRegistry
  workspaceId: string
}

function makeRegistry(): Harness {
  const registry = new MessagingGatewayRegistry({
    sessionManager: makeStubSessionManager(),
    credentialManager: makeStubCredentialManager(),
    getMessagingDir: (workspaceId: string) => join(dir, 'workspaces', workspaceId, 'messaging'),
    whatsapp: { workerEntry: '/dev/null' },
  })
  return { registry, workspaceId: 'ws-test' }
}

/**
 * Pair a supergroup at the workspace level by writing the config directly.
 * `bindWorkspaceSupergroup` requires a real adapter and an API call; for
 * unit tests we sidestep that by using updateConfig.
 */
async function pairSupergroup(harness: Harness, chatId = '-100123', title = 'Test SG') {
  await harness.registry.updateConfig(harness.workspaceId, {
    enabled: true,
    platforms: {
      telegram: {
        enabled: true,
        supergroup: { chatId, title, capturedAt: Date.now() },
      },
    } as never,
  })
}

/**
 * Reach into the registry via getConfig + reflective access on the workspace
 * state to inject a fake adapter. The registry exposes its gateways only
 * indirectly; for tests we read the private map.
 */
function injectAdapter(harness: Harness, adapter: PlatformAdapter): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state = (harness.registry as any).workspaces.get(harness.workspaceId)
  if (!state) throw new Error('workspace state missing — call pairSupergroup first')
  state.gateway.registerAdapter(adapter)
}

describe('MessagingGatewayRegistry.bindAutomationSession', () => {
  it('returns invalid-name for empty / whitespace / overlong topic names', async () => {
    const h = makeRegistry()
    await pairSupergroup(h)

    for (const name of ['', '   ', '\t', 'x'.repeat(129)]) {
      const result = await h.registry.bindAutomationSession({
        workspaceId: h.workspaceId,
        sessionId: 's1',
        topicName: name,
      })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toBe('invalid-name')
    }
  })

  it('returns no-supergroup when no supergroup is paired', async () => {
    const h = makeRegistry()
    const result = await h.registry.bindAutomationSession({
      workspaceId: h.workspaceId,
      sessionId: 's1',
      topicName: 'Reports',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('no-supergroup')
  })

  it('returns no-adapter when supergroup paired but adapter not registered', async () => {
    const h = makeRegistry()
    await pairSupergroup(h)
    const result = await h.registry.bindAutomationSession({
      workspaceId: h.workspaceId,
      sessionId: 's1',
      topicName: 'Reports',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('no-adapter')
  })

  it('returns topic-create-failed when createForumTopic throws', async () => {
    const h = makeRegistry()
    await pairSupergroup(h)
    const { adapter } = makeFakeTelegramAdapter({
      shouldFailCreate: true,
      failMessage: 'Bot lacks Manage Topics',
    })
    injectAdapter(h, adapter)

    const result = await h.registry.bindAutomationSession({
      workspaceId: h.workspaceId,
      sessionId: 's1',
      topicName: 'Reports',
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('topic-create-failed')
      expect(result.error).toContain('Manage Topics')
    }
  })

  it('creates a new topic on first call and reuses it on the second', async () => {
    const h = makeRegistry()
    await pairSupergroup(h, '-100999')
    const { adapter, createCalls } = makeFakeTelegramAdapter()
    injectAdapter(h, adapter)

    const first = await h.registry.bindAutomationSession({
      workspaceId: h.workspaceId,
      sessionId: 's1',
      topicName: 'Daily Digest',
    })
    expect(first.ok).toBe(true)
    if (first.ok) {
      expect(first.chatId).toBe('-100999')
      expect(first.threadId).toBe(100)
      expect(first.reused).toBe(false)
    }
    expect(createCalls.length).toBe(1)
    expect(createCalls[0]).toEqual({ chatId: '-100999', name: 'Daily Digest' })

    const second = await h.registry.bindAutomationSession({
      workspaceId: h.workspaceId,
      sessionId: 's2',
      topicName: 'Daily Digest',
    })
    expect(second.ok).toBe(true)
    if (second.ok) {
      expect(second.threadId).toBe(100)
      expect(second.reused).toBe(true)
    }
    expect(createCalls.length).toBe(1)
  })

  it('records a binding in the BindingStore on success', async () => {
    const h = makeRegistry()
    await pairSupergroup(h, '-100777', 'My SG')
    const { adapter } = makeFakeTelegramAdapter()
    injectAdapter(h, adapter)

    const result = await h.registry.bindAutomationSession({
      workspaceId: h.workspaceId,
      sessionId: 'sess-X',
      topicName: 'Errors',
    })
    expect(result.ok).toBe(true)

    const bindings = h.registry.getBindings(h.workspaceId)
    expect(bindings.length).toBe(1)
    const binding = bindings[0]!
    expect(binding.sessionId).toBe('sess-X')
    expect(binding.platform).toBe('telegram')
    expect(binding.channelId).toBe('-100777')
    expect(binding.threadId).toBe(100)
  })
})

describe('MessagingGatewayRegistry.bindWorkspaceSupergroup — chat-type validation', () => {
  it('rejects when getChatInfo returns null (unable to read chat)', async () => {
    const h = makeRegistry()
    const { adapter } = makeFakeTelegramAdapter({ chatInfo: null })
    h.registry.getConfig(h.workspaceId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = (h.registry as any).workspaces.get(h.workspaceId)
    state.gateway.registerAdapter(adapter)

    await expect(
      h.registry.bindWorkspaceSupergroup(h.workspaceId, 'telegram', '-100999'),
    ).rejects.toThrow(/unable to read chat metadata/i)
  })

  it('rejects when chat type is private (DM)', async () => {
    const h = makeRegistry()
    const { adapter } = makeFakeTelegramAdapter({
      chatInfo: { type: 'private' },
    })
    h.registry.getConfig(h.workspaceId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = (h.registry as any).workspaces.get(h.workspaceId)
    state.gateway.registerAdapter(adapter)

    await expect(
      h.registry.bindWorkspaceSupergroup(h.workspaceId, 'telegram', '8658570288'),
    ).rejects.toThrow(/chat type is "private"/)
  })

  it('rejects supergroups with topics disabled', async () => {
    const h = makeRegistry()
    const { adapter } = makeFakeTelegramAdapter({
      chatInfo: { type: 'supergroup', isForum: false, title: 'Plain SG' },
    })
    h.registry.getConfig(h.workspaceId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = (h.registry as any).workspaces.get(h.workspaceId)
    state.gateway.registerAdapter(adapter)

    await expect(
      h.registry.bindWorkspaceSupergroup(h.workspaceId, 'telegram', '-100999'),
    ).rejects.toThrow(/does not have topics enabled/i)
  })

  it('accepts forum supergroups and persists the title from getChatInfo', async () => {
    const h = makeRegistry()
    const { adapter } = makeFakeTelegramAdapter({
      chatInfo: { type: 'supergroup', isForum: true, title: 'My Forum' },
    })
    h.registry.getConfig(h.workspaceId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = (h.registry as any).workspaces.get(h.workspaceId)
    state.gateway.registerAdapter(adapter)

    const result = await h.registry.bindWorkspaceSupergroup(
      h.workspaceId,
      'telegram',
      '-100999',
      'fallback-title',
    )
    expect(result.title).toBe('My Forum')

    const sg = h.registry.getWorkspaceSupergroup(h.workspaceId)
    expect(sg).toEqual({
      chatId: '-100999',
      title: 'My Forum',
      capturedAt: expect.any(Number),
    })
  })
})

// ---------------------------------------------------------------------------
// POO-512/513 U4 — connector channel seam: external adapters + supersede
// ---------------------------------------------------------------------------

describe('MessagingGatewayRegistry connector-channel seam (POO-512/513 U4)', () => {
  function makeSeamRegistry(opts: {
    connectorChannel?: ConnectorChannelDeps
    isPlatformSuperseded?: (workspaceId: string, platform: PlatformType) => boolean
  } = {}) {
    const registry = new MessagingGatewayRegistry({
      sessionManager: makeStubSessionManager(),
      credentialManager: makeStubCredentialManager(),
      getMessagingDir: (workspaceId: string) => join(dir, 'workspaces', workspaceId, 'messaging'),
      whatsapp: { workerEntry: '/dev/null' },
      ...opts,
    })
    return { registry, workspaceId: 'ws-seam' }
  }

  function makeBridgedLikeAdapter(platform: PlatformType): PlatformAdapter {
    const noop = async () => {
      throw new Error('unused')
    }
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
      destroy: mock(async () => { connected = false }),
      isConnected: () => connected,
      onMessage: () => {},
      onButtonPress: () => {},
      sendText: async () => ({ messageId: 'm' }),
      editMessage: noop,
      sendButtons: noop,
      sendTyping: async () => {},
      sendFile: noop,
    } as unknown as PlatformAdapter
  }

  /**
   * Pre-write the workspace config the way a real boot finds it (enabled
   * lark, saved on disk) — updateConfig would bootstrap the workspace state
   * and make initializeWorkspace a no-op early-return.
   */
  function seedLarkConfig(harness: { registry: MessagingGatewayRegistry; workspaceId: string }): void {
    const messagingDir = join(dir, 'workspaces', harness.workspaceId, 'messaging')
    mkdirSync(messagingDir, { recursive: true })
    writeFileSync(
      join(messagingDir, 'config.json'),
      JSON.stringify({ enabled: true, platforms: { lark: { enabled: true } } }),
      'utf-8',
    )
  }

  it('registerExternalAdapter puts the adapter in the slot and replaces the previous one', async () => {
    const harness = makeSeamRegistry()
    const first = makeBridgedLikeAdapter('lark')
    const second = makeBridgedLikeAdapter('lark')

    await harness.registry.registerExternalAdapter(harness.workspaceId, first)
    // Observable through the gateway's adapter slot via the public accessor.
    const firstDestroy = (first as unknown as { destroy: ReturnType<typeof mock> }).destroy
    await harness.registry.registerExternalAdapter(harness.workspaceId, second)
    expect(firstDestroy).toHaveBeenCalledTimes(1)
    await harness.registry.unregisterExternalAdapter(harness.workspaceId, 'lark')
    const secondDestroy = (second as unknown as { destroy: ReturnType<typeof mock> }).destroy
    expect(secondDestroy).toHaveBeenCalledTimes(1)
  })

  it('unregisterExternalAdapter on an unknown workspace is a no-op', async () => {
    const harness = makeSeamRegistry()
    await expect(harness.registry.unregisterExternalAdapter('no-such-ws', 'lark')).resolves.toBeUndefined()
  })

  it('被接管平台 initializeWorkspace 跳过自身恢复（手填 Lark 让位，FCHAT-06）', async () => {
    const supersededPlatforms: string[] = []
    const harness = makeSeamRegistry({
      isPlatformSuperseded: (_ws, platform) => {
        supersededPlatforms.push(platform)
        return platform === 'lark'
      },
    })
    seedLarkConfig(harness)
    await harness.registry.initializeWorkspace(harness.workspaceId)

    // Lark was superseded → its restore was skipped: the runtime never left
    // the initial state (no 'connecting' → credentials-missing 'error' flip).
    expect(supersededPlatforms).toContain('lark')
    const runtime = harness.registry.getConfig(harness.workspaceId)?.runtime
    expect(runtime?.lark?.state).toBe('disconnected')

    // restorePlatform still works when called deliberately (U7 断开恢复).
    await harness.registry.restorePlatform(harness.workspaceId, 'lark')
    // Credentials are missing in this stub → the restore lands on the
    // honest error state, proving the restore actually ran.
    expect(harness.registry.getConfig(harness.workspaceId)?.runtime.lark?.state).toBe('error')
  })

  it('未被接管的平台 initializeWorkspace 照常恢复（现状行为不变）', async () => {
    const harness = makeSeamRegistry()
    seedLarkConfig(harness)
    await harness.registry.initializeWorkspace(harness.workspaceId)
    // No supersede → lark restored (fire-and-forget): wait for it to settle.
    const runtimeState = (): string => harness.registry.getConfig(harness.workspaceId)?.runtime.lark?.state ?? ''
    for (let i = 0; i < 100; i += 1) {
      if (runtimeState() !== 'connecting') break
      await Bun.sleep(10)
    }
    // Credentials missing → 'error' (the same terminal state the pre-U4 code
    // produced for this stub setup).
    expect(runtimeState()).toBe('error')
  })

  it('setConnectorChannelDeps fans out to already-bootstrapped gateways', async () => {
    const harness = makeSeamRegistry()
    seedLarkConfig(harness)
    await harness.registry.initializeWorkspace(harness.workspaceId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const state = (harness.registry as any).workspaces.get(harness.workspaceId)
    expect(state.gateway.getAdapter('lark')).toBeUndefined()

    const deps: ConnectorChannelDeps = {
      isManaged: () => true,
      getOwnerIds: async () => [],
      redeemClaimCode: async () => false,
      resolveUnboundTarget: async () => null,
    }
    expect(() => harness.registry.setConnectorChannelDeps(deps)).not.toThrow()
  })
})
