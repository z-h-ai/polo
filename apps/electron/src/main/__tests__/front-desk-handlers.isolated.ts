/**
 * POO-514 V8 — the front desk pin/unpin/list handlers, isolated (the lane
 * discipline: POLO_AI_CONFIG_DIR pinned BEFORE any repo module loads).
 */
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo514-front-desk-handlers-'))
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR

mock.module('electron', () => ({
  ipcMain: { handle: () => {}, on: () => {} },
  app: { isPackaged: false, getPath: () => TEMP_CONFIG_DIR, quit: () => {} },
  BrowserWindow: { fromWebContents: () => null, getFocusedWindow: () => null, getAllWindows: () => [] },
  webContents: { fromId: () => undefined, getAllWebContents: () => [] },
  nativeTheme: { shouldUseDarkColors: false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromDataURL: () => ({}) },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 0 }) },
  shell: { openExternal: async () => {}, openPath: async () => '' },
  BrowserView: class {},
}))

import { upsertConnectorInstance, readConnectorInstances } from '@polo-ai/shared/connectors/storage'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'

const ACCOUNT = 'acc-fd-h'
const SPACE = 'space-fd-h'
const WS = 'ws-fd-h'
const SCOPE = { accountId: ACCOUNT, productSpaceId: SPACE }

// The runtime fence: mock before the SessionManager/orchestrator imports load.
mock.module('@polo-ai/server-core/runtime/product-space-executions', () => ({
  getRuntimeActiveProductSpace: () => SPACE,
  getRuntimeActiveProductSpaceScope: () => SCOPE,
  getRuntimeFenceGeneration: () => 1,
  getTrustedAccountGeneration: () => 1,
  isRuntimeOfflineReadOnly: () => false,
  onRuntimeScopeChanged: () => () => {},
}))

const { registerFrontDeskHandlers } = await import('../handlers/front-desk')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')

function makeHarness(input: {
  rows?: ConnectionInstance[]
  bindings?: Array<{ platform: string; channelId: string; sessionId: string; pinned?: boolean }>
} = {}) {
  // Seed the connector row.
  if (input.rows) {
    for (const row of input.rows) upsertConnectorInstance(ACCOUNT, SPACE, row)
  }
  // A real BindingStore double for the workspace.
  const bindings = input.bindings ?? []
  const bound = new Map<string, { platform: string; channelId: string; sessionId: string; pinned?: boolean; channelName?: string }>()
  for (const b of bindings) {
    bound.set(`${b.platform}:${b.channelId}`, { ...b })
  }
  const fakeStore = {
    bind: (ws: string, sessionId: string, platform: string, channelId: string, _name?: string, _config?: unknown, _tid?: number, pinned?: boolean) => {
      bound.set(`${platform}:${channelId}`, { platform, channelId, sessionId, pinned })
    },
    unbind: (platform: string, channelId: string) => {
      bound.delete(`${platform}:${channelId}`)
    },
    findByChannel: (platform: string, channelId: string) => bound.get(`${platform}:${channelId}`),
    findBySession: (_sessionId: string) => [],
  }
  const handlers = new Map<string, (ctx: unknown, ...args: unknown[]) => Promise<unknown>>()
  const server = {
    handle: (channel: string, handler: (ctx: unknown, ...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler),
    push() {},
    async invokeClient() {},
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const webContentsId = 42
  const deps = {
    messagingRegistry: {
      getBindingStore: (ws: string) => ws === WS ? fakeStore : null,
      getAdapterFor: () => null,
    },
    windowManager: { getWorkspaceForWindow: (id: number) => id === webContentsId ? WS : null },
  }
  registerFrontDeskHandlers(server as never, deps as never)
  return {
    call: async (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`no handler for ${channel}`)
      return handler({ webContentsId }, ...args)
    },
    bound,
  }
}

const wecomConnected: ConnectionInstance = {
  connectorId: 'wecom',
  status: 'connected',
  owner: { ids: ['ENCRYPTED::owner'], source: 'claim_code', claimedAt: new Date().toISOString() },
}

describe('front desk handlers (POO-514 V8)', () => {
  beforeEach(() => {
    // Clean the connector store.
    try {
      const { removeConnectorInstance } = require('@polo-ai/shared/connectors/storage') as typeof import('@polo-ai/shared/connectors/storage')
      for (const connectorId of ['wecom', 'feishu', 'wechat', 'dingtalk'] as const) {
        removeConnectorInstance(ACCOUNT, SPACE, connectorId)
      }
    } catch { /* Fresh store. */ }
  })

  afterEach(() => {
    rmSync(join(TEMP_CONFIG_DIR, 'connectors'), { recursive: true, force: true })
  })

  test('pin: connected row → binding with pinned=true and channelId=owner.ids[0]', async () => {
    const h = makeHarness({ rows: [wecomConnected] })
    const result = await h.call(RPC_CHANNELS.messaging.PIN_CONNECTOR_CHANNEL, 'sess-1', 'wecom') as { ok: boolean; channelId: string }
    expect(result.ok).toBe(true)
    expect(result.channelId).toBe('ENCRYPTED::owner')
    const binding = h.bound.get('wecom:ENCRYPTED::owner')
    expect(binding?.sessionId).toBe('sess-1')
    expect(binding?.pinned).toBe(true)
  })

  test('pin: not connected → CONNECTOR_NOT_CONNECTED error', async () => {
    const h = makeHarness()
    await expect(h.call(RPC_CHANNELS.messaging.PIN_CONNECTOR_CHANNEL, 'sess-1', 'wecom'))
      .rejects.toThrow('CONNECTOR_NOT_CONNECTED')
  })

  test('pin: connected but no owner (unclaimed) → CONNECTOR_NOT_CONNECTED', async () => {
    const h = makeHarness({ rows: [{ connectorId: 'wecom', status: 'connected' }] })
    await expect(h.call(RPC_CHANNELS.messaging.PIN_CONNECTOR_CHANNEL, 'sess-1', 'wecom'))
      .rejects.toThrow('CONNECTOR_NOT_CONNECTED')
  })

  test('unpin: removes the binding', async () => {
    const h = makeHarness({ rows: [wecomConnected], bindings: [{ platform: 'wecom', channelId: 'ENCRYPTED::owner', sessionId: 'sess-1', pinned: true }] })
    const result = await h.call(RPC_CHANNELS.messaging.UNPIN_CONNECTOR_CHANNEL, 'wecom') as { ok: boolean }
    expect(result.ok).toBe(true)
    expect(h.bound.get('wecom:ENCRYPTED::owner')).toBeUndefined()
  })

  test('listPins: connected + pinned binding → one entry; unpinned → empty', async () => {
    const h = makeHarness({ rows: [wecomConnected], bindings: [{ platform: 'wecom', channelId: 'ENCRYPTED::owner', sessionId: 'sess-1', pinned: true }] })
    const result = await h.call(RPC_CHANNELS.messaging.LIST_CONNECTOR_PINS) as { pins: Array<{ sessionId: string; platform: string }> }
    expect(result.pins).toHaveLength(1)
    expect(result.pins[0]!.sessionId).toBe('sess-1')
    expect(result.pins[0]!.platform).toBe('wecom')

    // Unpin → empty.
    await h.call(RPC_CHANNELS.messaging.UNPIN_CONNECTOR_CHANNEL, 'wecom')
    const after = await h.call(RPC_CHANNELS.messaging.LIST_CONNECTOR_PINS) as { pins: unknown[] }
    expect(after.pins).toHaveLength(0)
  })
})
