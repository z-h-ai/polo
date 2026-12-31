/**
 * POO-673 C6 — 注册覆盖率与 fail-fast fixture（AC-C6-1）。
 *
 * 三道 fail-fast（新增通道/新增能力忘了接线时，这里先红）：
 * 1. 通道覆盖：extAccess 协议族形状冻结——10 个请求通道（预授权三 +
 *    invoke + 渲染方六）+ 5 个推送；registerExtAccessHandlers 注册面恰等
 *    于请求通道全集（协议加通道不注册 → 红）；三张策略集合划分恰不重不漏。
 * 2. 推送落点：每个推送通道常量在装配面（handlers + main/external-access）
 *    至少一个生产点被发射；confirmResolved 的结算钩子在确认服务层功能可达。
 * 3. 执行器覆盖：server-core 聚合器装配后，manifest 里 executor:
 *    'server-core' 的 exposed 条目全部注册；剩余 exposed 条目恰是
 *    electron-main 的三个飞书连接器 id（main 半边由 AC-C5-6 的
 *    registerAllRpcHandlers 断言钉住，见
 *    apps/electron/src/main/__tests__/connector-lifecycle-facade.isolated.ts）。
 *    CLI 命令表覆盖 = cli:true 的对表由 validate:guards 规则 9 把守
 *    （apps/cli/src/external-access/capability-ids.ts 字面量数组）。
 */

import { describe, expect, it, afterEach } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { CAPABILITY_MANIFEST, EXPOSED_CAPABILITIES } from '@polo-ai/shared/capabilities'
import type { RpcServer } from '../../transport/types'
import {
  registerExtAccessHandlers,
  EXT_ACCESS_PREAUTHORIZED_CHANNELS,
  EXT_ACCESS_RENDERER_CHANNELS,
  EXT_ACCESS_INVOKE_CHANNEL,
} from '../handlers'
import type { ExtAccessHandlersDeps } from '../handlers'
import { PairStore } from '../pair-store'
import { AuditLog } from '../audit'
import { AppLevelConfirmationService } from '../confirmation'
import { registeredCapabilityExecutorIds, unregisterCapabilityExecutor } from '../capability-registry'
import { registerServerCoreCapabilityExecutors } from '../executors/index'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'

const CH = RPC_CHANNELS.extAccess

/** 协议族请求通道（handlers 的 handle 面）。 */
const REQUEST_CHANNELS: ReadonlySet<string> = new Set([
  CH.PAIR_REQUEST,
  CH.PAIR_STATUS,
  CH.CAPABILITIES,
  CH.INVOKE,
  CH.PAIR_RESPOND,
  CH.LIST_PAIRS,
  CH.REVOKE_PAIR,
  CH.SET_ENABLED,
  CH.CONFIRM_RESPOND,
  CH.AUDIT_TAIL,
])

/** 协议族推送通道（Main → 渲染方）。 */
const PUSH_CHANNELS: ReadonlySet<string> = new Set([
  CH.PAIR_REQUESTED,
  CH.PAIR_RESOLVED,
  CH.CONFIRM_REQUESTED,
  CH.CONFIRM_RESOLVED,
  CH.CHANGED,
])

/** 生产装配面对每个推送通道的发射点（`RPC_CHANNELS.extAccess.<名>`）。 */
const PUSH_EMIT_SOURCES: ReadonlySet<string> = new Set([
  join(import.meta.dir, '../../external-access/handlers.ts'),
  join(import.meta.dir, '../../../../../apps/electron/src/main/external-access/index.ts'),
  join(import.meta.dir, '../../../../../apps/electron/src/main/external-access/presenter.ts'),
])

function fakeExtAccessDeps(root: string): ExtAccessHandlersDeps {
  return {
    pairStore: new PairStore(join(root, 'external-access', 'pairs.json')),
    auditLog: new AuditLog(join(root, 'external-access', 'audit.jsonl')),
    confirmations: new AppLevelConfirmationService({ present: () => {} }),
    resolveScope: () => ({ accountId: 'acc', productSpaceId: 'space', workspaceId: 'ws' }),
    resolveApprover: () => ({ accountId: 'acc', workspaceId: 'ws' }),
    resolveWindowWorkspace: () => 'ws',
    closePairConnections: () => {},
    presentPairRequested: () => {},
  }
}

afterEach(() => {
  for (const id of registeredCapabilityExecutorIds()) {
    unregisterCapabilityExecutor(id)
  }
})

describe('AC-C6-1 注册覆盖率：extAccess 通道族 fail-fast', () => {
  it('协议族形状冻结：恰 10 请求通道 + 5 推送，没有第三类', () => {
    const all = new Set(Object.values(CH))
    expect(all.size).toBe(REQUEST_CHANNELS.size + PUSH_CHANNELS.size)
    for (const channel of all) {
      expect(
        `${REQUEST_CHANNELS.has(channel) ? 'request' : ''}${PUSH_CHANNELS.has(channel) ? 'push' : ''}`,
      ).not.toBe('')
    }
  })

  it('registerExtAccessHandlers 注册面恰等于请求通道全集（新通道不注册即红）', () => {
    const root = mkdtempSync(join(tmpdir(), 'extaccess-cov-'))
    try {
      const handlers = new Map<string, unknown>()
      const server = {
        handle: (channel: string, handler: unknown) => { handlers.set(channel, handler) },
        push: () => {},
      } as unknown as RpcServer
      registerExtAccessHandlers(server, fakeExtAccessDeps(root))
      expect(handlers.size).toBe(REQUEST_CHANNELS.size)
      for (const channel of REQUEST_CHANNELS) {
        expect(handlers.has(channel)).toBe(true)
      }
      for (const channel of PUSH_CHANNELS) {
        // 推送不占 handle 面。
        expect(handlers.has(channel)).toBe(false)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('三张策略集合划分请求通道：预授权三 + invoke + 渲染方六，不重不漏', () => {
    expect(EXT_ACCESS_PREAUTHORIZED_CHANNELS.size).toBe(3)
    expect(EXT_ACCESS_RENDERER_CHANNELS.size).toBe(6)
    const union = new Set([
      ...EXT_ACCESS_PREAUTHORIZED_CHANNELS,
      ...EXT_ACCESS_RENDERER_CHANNELS,
      EXT_ACCESS_INVOKE_CHANNEL,
    ])
    expect(union.size).toBe(REQUEST_CHANNELS.size)
    for (const channel of REQUEST_CHANNELS) expect(union.has(channel)).toBe(true)
  })

  it('每个推送通道在装配面至少一个生产发射点（新推送无人发射即红）', () => {
    const constantNames: Record<string, string> = {}
    for (const [name, value] of Object.entries(CH)) {
      constantNames[value as string] = name
    }
    const sources = [...PUSH_EMIT_SOURCES].map(path => readFileSync(path, 'utf8'))
    for (const channel of PUSH_CHANNELS) {
      const constant = constantNames[channel]!
      // 装配面两种引用形都认：RPC_CHANNELS.extAccess.<名> 与本地别名 CH.<名>。
      const referenced = sources.some(source => source.includes(`.${constant}`))
      expect({ channel, constant, referenced }).toEqual({ channel, constant, referenced: true })
    }
  })

  it('confirmResolved 结算钩子功能可达：确认服务 settle 恰回调一次宿主钩子', async () => {
    const settled: Array<{ requestId: string; outcome: string }> = []
    const service = new AppLevelConfirmationService({
      present: () => {},
      onSettled: settlement => { settled.push({ requestId: settlement.requestId, outcome: settlement.outcome }) },
    })
    const { promise, requestId } = service.request({
      capabilityId: 'connector.feishu.connect',
      titleKey: 'capability.connector.feishu.connect.title',
      summary: 's',
      source: 'cli-direct',
      pairId: 'pair-cov',
      pairName: 'cov',
      workspaceId: 'ws',
      assertCurrent: () => {},
    })
    expect(service.resolveConfirm(requestId, true)).toBe(true)
    const result = await promise
    expect(result.approved).toBe(true)
    expect(settled).toEqual([{ requestId, outcome: 'approved' }])
  })
})

describe('AC-C6-1 注册覆盖率：执行器装配 fail-fast', () => {
  it('server-core 聚合器装配后，executor=server-core 的 exposed 条目全部注册', () => {
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: 'ws' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    const server = {
      handle: () => {},
      push: () => {},
      invokeClient: async () => null,
      hasClientCapability: () => false,
      findClientsWithCapability: () => [],
    } as unknown as RpcServer
    registerServerCoreCapabilityExecutors(deps, server)

    const registered = new Set(registeredCapabilityExecutorIds())
    const serverCoreIds = EXPOSED_CAPABILITIES
      .filter(entry => entry.executor === 'server-core')
      .map(entry => entry.id)
    expect(serverCoreIds.length).toBeGreaterThan(0)
    for (const id of serverCoreIds) {
      expect({ id, registered: registered.has(id) }).toEqual({ id, registered: true })
    }
  })

  it('exposed 全集 = server-core 已注册 ∪ electron-main 三飞书（缺口即红；main 半边由 AC-C5-6 钉住）', () => {
    const deps = {
      sessionManager: { getWorkspaces: () => [{ id: 'ws' }] },
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
    } as unknown as HandlerDeps<ISessionManager>
    const server = {
      handle: () => {},
      push: () => {},
      invokeClient: async () => null,
      hasClientCapability: () => false,
      findClientsWithCapability: () => [],
    } as unknown as RpcServer
    registerServerCoreCapabilityExecutors(deps, server)

    const registered = new Set(registeredCapabilityExecutorIds())
    const electronMainIds = EXPOSED_CAPABILITIES
      .filter(entry => entry.executor === 'electron-main')
      .map(entry => entry.id)
    expect(electronMainIds).toEqual([
      'connector.feishu.status',
      'connector.feishu.connect',
      'connector.feishu.disconnect',
    ])
    for (const entry of EXPOSED_CAPABILITIES) {
      const covered = registered.has(entry.id) || electronMainIds.includes(entry.id)
      expect({ id: entry.id, covered }).toEqual({ id: entry.id, covered: true })
    }
    // 清单一致性护栏：exposed 条目全部在 CAPABILITY_MANIFEST 里（派生视图没漂移）。
    expect(EXPOSED_CAPABILITIES.length).toBe(
      CAPABILITY_MANIFEST.filter(entry => entry.status === 'exposed').length,
    )
  })
})
