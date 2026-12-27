import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { HandlerFn, RpcServer } from '@polo-ai/server-core/transport'

/**
 * POO-514 V3 — the labels DELETE/CREATE handlers pass the crud layer's
 * `LABEL_PROTECTED` error through UNCHANGED: the renderer's delete on a
 * source preset must surface the exact code (the transport serializes
 * err.message verbatim), never a generic HANDLER_ERROR wrapper or a
 * swallowed success.
 */

let workspaceRoot: string

// getWorkspaceByNameOrId is the only symbol labels.ts pulls from the config
// barrel — point it at a throwaway workspace root so the real crud + storage
// + source-label seeding run against temp disk.
mock.module('@polo-ai/shared/config', () => ({
  getWorkspaceByNameOrId: () => ({ rootPath: workspaceRoot, name: 'labels-protected-test' }),
}))

const { registerLabelsHandlers } = await import('../labels')

function createHarness() {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler)
    },
    push() {},
    async invokeClient() {
      return undefined
    },
    hasClientCapability() {
      return false
    },
    findClientsWithCapability() {
      return []
    },
  }
  registerLabelsHandlers(server, {} as Parameters<typeof registerLabelsHandlers>[1])
  return {
    async invoke(channel: string, ...args: unknown[]) {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`no handler for ${channel}`)
      return handler({} as Parameters<HandlerFn>[0], ...args)
    },
  }
}

beforeEach(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true })
  workspaceRoot = mkdtempSync(join(tmpdir(), 'labels-rpc-protected-'))
})

describe('labels rpc LABEL_PROTECTED passthrough (POO-514 V3)', () => {
  it('DELETE on a seeded source preset rejects with the exact LABEL_PROTECTED message', async () => {
    const harness = createHarness()
    const tree = await harness.invoke(RPC_CHANNELS.labels.LIST, 'labels-protected-test') as Array<{ id: string; sourceTag?: string; protected?: boolean }>
    const feishu = tree.find(label => label.sourceTag === 'feishu')
    expect(feishu?.protected).toBe(true)

    let caught: unknown = null
    try {
      await harness.invoke(RPC_CHANNELS.labels.DELETE, 'labels-protected-test', feishu!.id)
    } catch (err) {
      caught = err
    }
    expect(caught).not.toBeNull()
    expect((caught as Error).message).toBe('LABEL_PROTECTED')

    // And the preset survives the rejected delete.
    const after = await harness.invoke(RPC_CHANNELS.labels.LIST, 'labels-protected-test') as Array<{ id: string }>
    expect(after.some(label => label.id === feishu!.id)).toBe(true)
  })

  it('DELETE on an unprotected label still succeeds through the same channel', async () => {
    const harness = createHarness()
    await harness.invoke(RPC_CHANNELS.labels.CREATE, 'labels-protected-test', { name: 'Temporary' })

    const result = await harness.invoke(RPC_CHANNELS.labels.DELETE, 'labels-protected-test', 'temporary') as { stripped: number }
    expect(result.stripped).toBe(0)

    const tree = await harness.invoke(RPC_CHANNELS.labels.LIST, 'labels-protected-test') as Array<{ id: string }>
    expect(tree.some(label => label.id === 'temporary')).toBe(false)
  })
})
