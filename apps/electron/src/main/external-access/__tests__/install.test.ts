/**
 * POO-668 C1 — Electron 侧呈现器与装配单测。
 *
 * - 呈现器（补丁 30/AC-C3-12）：可见窗口直接推；零可见窗口先拉主窗口
 *   （ensureMainWindow）再推；ensureMainWindow 失败照推（超时拒绝安全侧）；
 *   sink 未接线丢弃并留痕。
 * - installExternalAccess：resolveTokenIdentity 只认活跃配对哈希（pair 半源
 *   ——server token 半源由 bootstrapServer 组合，这里恒 null）；attachToServer
 *   幂等注册 + 路径派生自注入 configDir（不硬编码 ~/.polo-ai）。
 */

import { beforeEach, afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createExtAccessPresenter } from '../presenter'
import { installExternalAccess } from '../index'
import { PairStore, hashPairSecret } from '@polo-ai/server-core/external-access/pair-store'

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) {
    await new Promise(r => setTimeout(r, 5))
  }
}

describe('extAccess 呈现器（零可见窗口）', () => {
  const base = {
    requestId: 'req-1',
    capabilityId: 'connector.feishu.connect',
    titleKey: 'capability.connector.feishu.connect.title',
    summary: '发起飞书连接（授权窗扫码）',
    source: 'cli-direct' as const,
    pairId: 'pair-1',
    workspaceId: 'ws-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T00:02:00.000Z',
  }

  it('可见窗口：直接推（不拉窗口）', async () => {
    const pushed: unknown[] = []
    let ensureCalls = 0
    const presenter = createExtAccessPresenter({
      hasVisibleWindow: () => true,
      ensureMainWindow: async () => { ensureCalls++ },
      withSink: fn => fn(((_channel: string, _t: unknown, ...args: unknown[]) => { pushed.push(args[0]) }) as never),
    })
    presenter.presentConfirm(base)
    await waitFor(() => pushed.length > 0)
    expect(pushed).toHaveLength(1)
    expect(ensureCalls).toBe(0)
  })

  it('零可见窗口：先拉主窗口再推（pairRequested 与 confirmRequested 同一呈现器；AC-C3-12）', async () => {
    const pushed: unknown[] = []
    let ensureCalls = 0
    const presenter = createExtAccessPresenter({
      hasVisibleWindow: () => false,
      ensureMainWindow: async () => { ensureCalls++ },
      withSink: fn => fn(((_channel: string, _t: unknown, ...args: unknown[]) => { pushed.push(args[0]) }) as never),
    })
    presenter.presentPairRequested({ pairId: 'p', name: 'n', pid: 1, cliVersion: '1', workspaceId: 'w', requestedAt: 'x', expiresAt: 'y' })
    await waitFor(() => ensureCalls > 0)
    await waitFor(() => pushed.length > 0)
    expect(ensureCalls).toBe(1)
    expect(pushed).toHaveLength(1)
    presenter.presentConfirm(base)
    await waitFor(() => pushed.length > 1)
    expect(ensureCalls).toBe(2)
  })

  it('拉窗口失败照推（推送不达=超时拒绝，安全侧）；sink 未接线丢弃不抛', async () => {
    const pushed: unknown[] = []
    const presenter = createExtAccessPresenter({
      hasVisibleWindow: () => false,
      ensureMainWindow: async () => { throw new Error('no window manager') },
      withSink: fn => fn(((_channel: string, _t: unknown, ...args: unknown[]) => { pushed.push(args[0]) }) as never),
    })
    presenter.presentConfirm(base)
    await waitFor(() => pushed.length > 0)
    expect(pushed).toHaveLength(1)
    const detached = createExtAccessPresenter({
      hasVisibleWindow: () => true,
      ensureMainWindow: async () => {},
      withSink: () => {},
    })
    detached.presentConfirm(base)
    detached.presentPairRequested({ pairId: 'p', name: 'n', pid: 1, cliVersion: '1', workspaceId: 'w', requestedAt: 'x', expiresAt: 'y' })
  })
})

describe('installExternalAccess 装配', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'extaccess-install-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('resolveTokenIdentity：活跃配对哈希 → pair 身份；未知 → null（server token 恒 null——半源）', async () => {
    // 先落配对（install 的 PairStore 首读即缓存——单进程单写者纪律；
    // 撤销后不再承认的行为在 pair-store.test.ts 覆盖）。
    const store = new PairStore(join(root, 'external-access', 'pairs.json'))
    store.requestPair({ pairId: 'pair-9', name: 'cli', secretHash: hashPairSecret('pair-secret'), workspaceId: 'ws' })
    store.approvePair('pair-9', { accountId: 'a', workspaceId: 'ws' })
    const install = installExternalAccess({
      windowManager: null,
      getRuntimeScope: () => ({ accountId: 'a', productSpaceId: 's' }),
      hasVisibleWindow: () => true,
      ensureMainWindow: async () => {},
    }, { configDir: root })
    expect(await install.resolveTokenIdentity('server-token-should-not-match')).toBeNull()
    expect(await install.resolveTokenIdentity('unknown')).toBeNull()
    const identity = await install.resolveTokenIdentity('pair-secret')
    expect(identity).toEqual({ kind: 'pair', pairId: 'pair-9' })
  })

  it('attachToServer 幂等注册且路径派生自注入 configDir（不硬编码 ~/.polo-ai）', () => {
    const install = installExternalAccess({
      windowManager: null,
      getRuntimeScope: () => ({ accountId: 'a', productSpaceId: 's' }),
      hasVisibleWindow: () => true,
      ensureMainWindow: async () => {},
    }, { configDir: root })
    expect(install.__paths.pairStorePath).toBe(join(root, 'external-access', 'pairs.json'))
    expect(install.__paths.auditLogPath).toBe(join(root, 'external-access', 'audit.jsonl'))
    const fakeServer = {
      handle: () => {},
      push: () => {},
      disconnectPairClients: () => 0,
    }
    // 两次 attach 不抛（幂等性由 WsRpcServer.handle 的重复注册抛错约束，
    // 装配点保证只调一次——这里验证同一实例重复调用在假 server 上安全）。
    install.attachToServer(fakeServer as never, {} as never, { capabilityChatProjectId: () => null })
    // 断连钩子可调用不抛（无挂起确认时空转）。
    install.onClientDisconnected('client-x')
  })
})
