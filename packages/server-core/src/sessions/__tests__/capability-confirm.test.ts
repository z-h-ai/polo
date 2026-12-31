/**
 * POO-668 C1 · AC-C1-22 / AC-C1-9 — capability_confirm 确认分支。
 *
 * - 桌面回合高危确认复用每会话 gate（permission_request 管线，
 *   type:'capability_confirm'，卡片无「始终允许」）。
 * - respondToPermission：alwaysAllow / rememberForMinutes / persistent 一律
 *   返回 false（AC-C1-22；AC-C1-9）；plain 允许/拒绝送达 gate。
 * - 回合停止（通用清理）不删 capability_confirm 条目——由 gate 结算；
 *   steer（中流插话）照 POO-286 先例拒挂起确认。
 * - 计划模式：presentCapabilityConfirmOnDesktopTurn 在非 desktop/hidden
 *   回合抛不可用（registry 记 confirm_unavailable）。
 */

import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostActionConfirmationGate } from '@polo-ai/shared/agent/assistant-host-tools'
import { setupI18n } from '@polo-ai/shared/i18n'
import { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount } from '../../runtime/product-space-executions'
import { setSyncTrustedProductSpaceAccountId } from '../../handlers/rpc/trusted-product-space-account'

const TEST_ACCOUNT_ID = 'account-a'
const TEST_SPACE_ID = 'space-personal'

const { SessionManager, createManagedSession } = await import('../SessionManager.ts')

describe('capability_confirm（POO-668 C1 补丁 18）', () => {
  let tmpRoot: string
  let sm: import('../SessionManager.ts').SessionManager
  const events: Array<Record<string, unknown>> = []

  beforeEach(() => {
    setupI18n()
    tmpRoot = mkdtempSync(join(tmpdir(), 'cap-confirm-'))
    sm = new SessionManager()
    events.length = 0
    // 事件边界过空间围栏（sendEvent 的 activeProductSpaceId 检查）。
    setSyncTrustedProductSpaceAccountId(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpaceAccount(TEST_ACCOUNT_ID)
    setRuntimeActiveProductSpace(TEST_SPACE_ID)
    sm.setEventSink(((_channel: string, _target: unknown, event: Record<string, unknown>) => {
      events.push(event)
    }) as never)
  })

  afterEach(() => {
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  interface Seeded {
    sid: string
    gate: HostActionConfirmationGate
    managed: { activeTurnSource?: string; hidden?: boolean }
  }

  function seed(activeTurnSource: string, hidden = false): Seeded {
    const sid = `cap-confirm-${activeTurnSource}${hidden ? '-hidden' : ''}`
    const managed = createManagedSession(
      { id: sid, permissionMode: 'ask' },
      { id: 'ws_cap', name: 'Cap WS', rootPath: tmpRoot, createdAt: Date.now() } as never,
      // productSpaceId=活动空间（sendEvent 的空间围栏要求一致才投递）。
      { activeTurnSource, hidden, isProcessing: true, productSpaceId: TEST_SPACE_ID, accountId: TEST_ACCOUNT_ID } as never,
    )
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sid, managed)
    // 桌面回合的每会话 gate（attachAssistantHostTools 在真实 agent 创建时装，
    // 测试里直接装同一形状——presentCapabilityConfirmOnDesktopTurn 取的就是
    // 这张表）。
    const gate = new HostActionConfirmationGate({
      assertCurrent: () => {
        if ((sm as unknown as { sessions: Map<string, unknown> }).sessions.get(sid) !== managed) throw new Error('session replaced')
        if (!managed.activeTurnSource) throw new Error('turn ended')
      },
    })
    ;(sm as unknown as { assistantPublishConfirmations: Map<string, HostActionConfirmationGate> }).assistantPublishConfirmations.set(sid, gate)
    return { sid, gate, managed }
  }

  // 形状=CapabilityConfirmRequestCore（registry 构造后经 confirm.request
  // 传入——直调夹具带同样的 summaryKey/summaryParams）。
  const REQUEST = {
    capabilityId: 'connector.feishu.connect',
    titleKey: 'capability.connector.feishu.connect.title',
    summary: '发起飞书连接（授权窗扫码）',
    summaryKey: 'capability.connector.feishu.connect.summary.default',
  }

  async function present(seed: Seeded): Promise<{ requestId: string; promise: Promise<boolean> }> {
    const fn = (sm as unknown as { presentCapabilityConfirmOnDesktopTurn: (managed: unknown, request: typeof REQUEST) => Promise<boolean> }).presentCapabilityConfirmOnDesktopTurn.bind(sm)
    let requestId = ''
    const promise = fn(seed.managed, REQUEST).then(approved => approved)
    // present 同步发生——pendingPermissionRequests 已登记；从 gate pending
    // 拿 requestId：改从事件里取（permission_request 事件带 requestId）。
    await new Promise(r => setTimeout(r, 5))
    const card = events.find(e => e.type === 'permission_request') as { request?: { requestId: string; toolName?: string; type?: string } } | undefined
    requestId = card?.request?.requestId ?? ''
    return { requestId, promise }
  }

  it('桌面回合：卡片走 permission_request（capability_confirm 标记、工具名、无始终允许）', async () => {
    const seeded = seed('desktop')
    const { requestId } = await present(seeded)
    expect(requestId).not.toBe('')
    const card = events.find(e => e.type === 'permission_request') as { request?: { requestId: string; toolName?: string; type?: string } }
    expect(card.request).toMatchObject({ requestId, toolName: 'connector_feishu_connect', type: 'mcp_mutation' })
    // 复审 P2-7：结构化摘要键+插值参数随卡透传（桌面 permission_request 卡）。
    expect((card.request as Record<string, unknown>).summaryKey).toBe('capability.connector.feishu.connect.summary.default')
    // pendingPermissionRequests 里是 capability_confirm 类型。
    const pending = (sm as unknown as { pendingPermissionRequests: Map<string, { type?: string }> }).pendingPermissionRequests.get(requestId)
    expect(pending?.type).toBe('capability_confirm')
  })

  it('AC-C1-22：alwaysAllow / rememberForMinutes / persistent 一律 false；plain 允许送达 gate', async () => {
    const seeded = seed('desktop')
    const { requestId, promise } = await present(seeded)
    const respond = (sm as unknown as { respondToPermission: (sessionId: string, requestId: string, allowed: boolean, alwaysAllow: boolean, options?: import('@polo-ai/shared/protocol').PermissionResponseOptions) => boolean }).respondToPermission.bind(sm)
    // alwaysAllow → false（且不结算 gate）。
    expect(respond(seeded.sid, requestId, true, true)).toBe(false)
    expect(respond(seeded.sid, requestId, true, false, { rememberForMinutes: 30 })).toBe(false)
    expect(respond(seeded.sid, requestId, true, false, { persistent: true })).toBe(false)
    // 条目仍在（三次拒绝都不消费）。
    expect((sm as unknown as { pendingPermissionRequests: Map<string, unknown> }).pendingPermissionRequests.has(requestId)).toBe(true)
    // plain 批准 → 送达 gate（批准时 assertCurrent 复核在途状态）。
    expect(respond(seeded.sid, requestId, true, false)).toBe(true)
    expect(await promise).toBe(true)
  })

  it('AC-C1-22：拒绝路径（plain false）→ gate 结算 false（未执行）', async () => {
    const seeded = seed('desktop')
    const { requestId, promise } = await present(seeded)
    const respond = (sm as unknown as { respondToPermission: (sessionId: string, requestId: string, allowed: boolean, alwaysAllow: boolean, options?: import('@polo-ai/shared/protocol').PermissionResponseOptions) => boolean }).respondToPermission.bind(sm)
    expect(respond(seeded.sid, requestId, false, false)).toBe(true)
    expect(await promise).toBe(false)
  })

  it('回合停止：clearGenericPermissionRequestsForSession 不删 capability_confirm，由 gate 结算（补丁 18 ⑭）', async () => {
    const seeded = seed('desktop')
    const { requestId, promise } = await present(seeded)
    // 回合停止的通用清理（publish_confirm/browser_action/capability_confirm
    // 全部跳过——gate 自己结算）。
    ;(sm as unknown as { clearGenericPermissionRequestsForSession: (sid: string) => void }).clearGenericPermissionRequestsForSession(seeded.sid)
    expect((sm as unknown as { pendingPermissionRequests: Map<string, unknown> }).pendingPermissionRequests.has(requestId)).toBe(true)
    // gate 结算（停止语义 = abort/取消 → deny）。
    seeded.gate.cancel()
    expect(await promise).toBe(false)
    // 结算后条目由 respondToPermission 消费——gate.cancel 不经它，条目
    // 仍挂到 finally 清理（present 的 finally 删）。
    await new Promise(r => setTimeout(r, 5))
    expect((sm as unknown as { pendingPermissionRequests: Map<string, unknown> }).pendingPermissionRequests.has(requestId)).toBe(false)
  })

  it('非 desktop / hidden 回合：present 抛不可用（app-level 通道承担 CLI/配对）', async () => {
    const headless = seed('headless')
    const fn = (sm as unknown as { presentCapabilityConfirmOnDesktopTurn: (managed: unknown, request: typeof REQUEST) => Promise<boolean> }).presentCapabilityConfirmOnDesktopTurn.bind(sm)
    expect(() => fn(headless.managed, REQUEST)).toThrow(/interactive desktop turn/)
    const hidden = seed('desktop', true)
    expect(() => fn(hidden.managed, REQUEST)).toThrow(/interactive desktop turn/)
  })
})
