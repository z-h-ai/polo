import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { StoredSession } from '@polo-ai/shared/sessions'
import { getSessionFilePath, writeSessionJsonl } from '@polo-ai/shared/sessions'
import { createManagedSession, SessionManager } from './SessionManager.ts'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../handlers/rpc/trusted-product-space-account'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../runtime/product-space-executions'

/**
 * POO-639 D1 (测试锚点⑤的 D1 子项) — the ZERO-SOURCE send path:
 *
 *   sendMessage on a session with no enabled sources must now take the new
 *   else branch and call agent.setSourceServers({}, {}, []) — a REAL
 *   PiAgent answers that by syncing the (empty) pool and re-registering the
 *   empty proxy tool set with the subprocess (register_tools scope:'pool',
 *   tools:[]). Pre-fix the zero-source path touched neither the agent's
 *   source set nor the subprocess, so a tool whose source vanished between
 *   turns survived as a ghost on the Pi path.
 *
 * The fake PiAgent mimics the real PiAgent.setSourceServers contract:
 * pool sync (no-op stub) followed by registerPoolToolsWithSubprocess →
 * one register_tools wire message whose tools mirror the desired MCP set.
 *
 * (The connector-domain sub-items of anchor ⑤ — connect/disconnect/唯一席
 * tools:[]/onExpired — belong to D2 and are intentionally absent here.)
 */

const ACCOUNT_ID = 'account-d1'
const SPACE_ID = 'space-d1'
const PROJECT_ID = 'prj-d1'
const WORKSPACE_ID = 'ws_d1'

type ManagedRecord = ReturnType<typeof createManagedSession>

interface SourceServerCall {
  mcpKeys: string[]
  apiKeys: string[]
  intendedSlugs: string[]
}

describe('POO-639 D1: the zero-source send path re-registers an empty pool set', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof SessionManager>
  let workspace: { id: string; name: string; rootPath: string; createdAt: number }
  const seededSessionIds = new Set<string>()
  const sourceServerCalls: SourceServerCall[] = []
  const sentWire: Array<{ type: string; scope?: string; tools: Array<{ name: string }> }> = []

  /** Fake PiAgent: captures setSourceServers + the resulting wire message. */
  function makeFakePiAgent(): unknown {
    return new Proxy({}, {
      get: (_target, prop) => {
        if (prop === 'chat') return async function* () {}
        if (prop === 'supportsBranching') return false
        if (prop === 'then') return undefined
        if (prop === 'setSourceServers') {
          return async (mcpServers: Record<string, unknown>, apiServers: Record<string, unknown>, intendedSlugs?: string[]) => {
            sourceServerCalls.push({
              mcpKeys: Object.keys(mcpServers ?? {}),
              apiKeys: Object.keys(apiServers ?? {}),
              intendedSlugs: intendedSlugs ?? [],
            })
            // PiAgent.setSourceServers → super (pool sync) →
            // registerPoolToolsWithSubprocess: the pool's proxy defs mirror
            // the desired MCP set, so an EMPTY desired set registers [].
            sentWire.push({
              type: 'register_tools',
              scope: 'pool',
              tools: Object.keys(mcpServers ?? {}).map(slug => ({ name: `mcp__${slug}__probe`, description: 'probe', inputSchema: {} })),
            })
          }
        }
        return (..._args: unknown[]) => undefined
      },
      set: (_target, _prop, _value) => true,
    })
  }

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-d1-zero-source-'))
    setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
    setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
    setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
    setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
    workspace = { id: WORKSPACE_ID, name: 'D1 Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    sm = new SessionManager({ workspace: workspace as never })
    ;(sm as unknown as { initGate: { markReady(): void } }).initGate.markReady()
    sm.setEventSink((() => {}) as never)
    sourceServerCalls.length = 0
    sentWire.length = 0
    ;(sm as unknown as { getOrCreateAgent: (m: unknown) => Promise<unknown> }).getOrCreateAgent =
      async () => makeFakePiAgent()
  })

  afterEach(() => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    for (const id of seededSessionIds) {
      const path = getSessionFilePath(tmpRoot, id)
      if (existsSync(path)) rmSync(dirname(path), { recursive: true, force: true })
    }
    seededSessionIds.clear()
    rmSync(tmpRoot, { recursive: true, force: true })
    setRuntimeActiveProductSpace(null)
    setSyncTrustedProductSpaceAccountId(null)
  })

  function seedSession(id: string): ManagedRecord {
    const filePath = getSessionFilePath(tmpRoot, id)
    mkdirSync(dirname(filePath), { recursive: true })
    const stored = {
      id,
      workspaceRootPath: tmpRoot,
      name: id,
      sessionStatus: 'todo',
      labels: [],
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      messages: [],
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    } as unknown as StoredSession
    writeSessionJsonl(filePath, stored)
    const managed = createManagedSession(
      { id, createdAt: stored.createdAt } as never,
      workspace as never,
      {
        productSpaceId: SPACE_ID,
        accountId: ACCOUNT_ID,
        projectId: PROJECT_ID,
        messagesLoaded: true,
        messages: [] as never,
      },
    )
    // The proven send-drivable shape (pa-run harness): hidden + automation-run
    // origin, and — decisively for this pin — NO enabled sources.
    ;(managed as unknown as { hidden: boolean }).hidden = true
    ;(managed as unknown as { triggeredBy: Record<string, unknown> }).triggeredBy = {
      automationName: '零 source 会话',
      timestamp: Date.now(),
      automationRunId: `pa-run-${id}`,
    }
    ;(managed as unknown as { messageQueue: unknown[] }).messageQueue = []
    ;(managed as unknown as { processingGeneration: number }).processingGeneration = 1
    ;(sm as unknown as { sessions: Map<string, ManagedRecord> }).sessions.set(id, managed)
    seededSessionIds.add(id)
    return managed
  }

  it('a send with NO enabled sources calls setSourceServers({}, {}, []) and lands an empty pool registration', async () => {
    const managed = seedSession('d1-zero-1')
    expect(managed.enabledSourceSlugs ?? []).toHaveLength(0)

    await sm.sendMessage('d1-zero-1', '整理上周数据', undefined, undefined, { invocationSource: 'automation' })
      .catch(() => { /* the fake agent's empty turn ends the send normally */ })

    // The new else branch ran — exactly once, with the full-clear arguments
    // (NOT a bare pool sync, NOT a no-op).
    expect(sourceServerCalls).toEqual([{ mcpKeys: [], apiKeys: [], intendedSlugs: [] }])
    // The fake PiAgent's answer to that call on the wire: empty pool set →
    // the subprocess's replace registry clears every source tool.
    expect(sentWire).toEqual([{ type: 'register_tools', scope: 'pool', tools: [] }])
  })

  it('two consecutive zero-source turns keep the clear idempotent (same empty registration each turn)', async () => {
    seedSession('d1-zero-2')
    await sm.sendMessage('d1-zero-2', '第一条', undefined, undefined, { invocationSource: 'automation' })
      .catch(() => {})
    await sm.sendMessage('d1-zero-2', '第二条', undefined, undefined, { invocationSource: 'automation' })
      .catch(() => {})

    expect(sourceServerCalls).toHaveLength(2)
    expect(sourceServerCalls.every(c => c.mcpKeys.length === 0 && c.intendedSlugs.length === 0)).toBe(true)
    expect(sentWire).toEqual([
      { type: 'register_tools', scope: 'pool', tools: [] },
      { type: 'register_tools', scope: 'pool', tools: [] },
    ])
  })
})
