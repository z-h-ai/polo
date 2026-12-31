/**
 * POO-672 C5 — connector-lifecycle-facade 定向守卫（isolated lane）。
 *
 * 覆盖（卡验收映射）：
 * - AC-C5-5 / AC-C5-9：status 归一 data={state, instance?} 三态如实；
 *   知情注明落成断言——首见已连接行经 status 查询写 connectedOnceAt
 *   （非纯读，与渲染方 GET 行为一致）。
 * - AC-C5-2：connect 批准（确认层 mock）→ data={started:true,...}、行翻
 *   connecting、授权窗打开；绝不等连接完成。
 * - AC-C5-3：connect 拒绝 → 零副作用（无窗口、无行、无 push、无会话）。
 *   结构依据：确认在 invokeCapability 总闸层，执行器只在批准后被调——
 *   C1 骨架版 invokeCapability 尚未接完整总闸链（一律
 *   CAPABILITY_UNAVAILABLE），这里按补丁 06 契约立最小确认替身。
 * - AC-C5-4：disconnect 批准 → 凭据删除、实例行移除、实例目录烧掉、
 *   CHANGED push；拒绝 → 行与凭据原样。
 * - 无窗口管理器 fail closed：EXT_ACCESS_CONFIRM_UNAVAILABLE，批准后
 *   仍不执行、零副作用（补丁 33）。
 * - AC-C5-6（接线半边）：registerAllRpcHandlers 的 C5 装配行把三执行器
 *   注册进 C1 注册表——CLI 直调出口（extAccess:invoke → invokeCapability
 *   → 同一注册表）能看到这三个 id（骨架总闸对已登记 id 返回
 *   CAPABILITY_UNAVAILABLE 而非 UNKNOWN，可区分）；CLI 全链真机归 C2/C7。
 * - AC-C5-8：装配处 deps 来自 registerAllRpcHandlers 实参（本文件只经
 *   registerAllRpcHandlers 触发注册，未给 facade 第二个 deps 入口）；
 *   幂等（测试里 registerAllRpcHandlers 可能被同进程多次调）。
 *
 * 红线：真实 CLI 与真实网络永不运行（fake lark-cli）；CONFIG_DIR 钉在
 * 临时目录（connectors-handler.isolated.ts 同款纪律）。
 */

// ---- Environment pin: MUST run before any repo import (CONFIG_DIR const). ----
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo672-connector-facade-'))
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR
const RESOURCES_BASE = join(TEMP_CONFIG_DIR, 'resources-base')
process.env.POLO_AI_RESOURCES_BASE = RESOURCES_BASE
const FEISHU_CLI_PATH = join(RESOURCES_BASE, 'resources', 'bin', `${process.platform}-${process.arch}`, 'lark-cli')

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import type { CapabilityExecutor, CapabilityExecutorContext } from '@polo-ai/server-core/external-access/types'

// The wiring describe imports ../handlers/index → the FULL GUI handler
// surface, which touches many electron symbols (registration.test.ts's
// stub set, plus app.getPath pinned to the temp root for the connector
// drivers).
mock.module('electron', () => ({
  ipcMain: {
    handle: () => {},
    on: () => {},
  },
  app: {
    isPackaged: false,
    getAppPath: () => TEMP_CONFIG_DIR,
    getPath: (name: string) => join(TEMP_CONFIG_DIR, `mock-${name}`),
    quit: () => {},
    dock: { setIcon: () => {}, setBadge: () => {} },
  },
  nativeTheme: { shouldUseDarkColors: false },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromDataURL: () => ({}),
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showMessageBox: async () => ({ response: 0 }),
  },
  shell: {
    openExternal: async () => {},
    openPath: async () => '',
    showItemInFolder: () => {},
  },
  BrowserWindow: {
    fromWebContents: () => null,
    getFocusedWindow: () => null,
    getAllWindows: () => [],
  },
  webContents: {
    fromId: () => undefined,
    getAllWebContents: () => [],
  },
  BrowserView: class {},
  Menu: {
    buildFromTemplate: () => ({ popup: () => {} }),
  },
  session: {},
}))

const {
  CONNECTOR_FEISHU_CONNECT_CAPABILITY_ID,
  CONNECTOR_FEISHU_DISCONNECT_CAPABILITY_ID,
  CONNECTOR_FEISHU_STATUS_CAPABILITY_ID,
  createConnectorLifecycleExecutors,
} = await import('../connectors/connector-lifecycle-facade')
const { invokeCapability, registeredCapabilityExecutorIds } = await import('@polo-ai/server-core/external-access/capability-registry')
const { getCredentialManager } = await import('@polo-ai/shared/credentials')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
const { connectorInstanceKey } = await import('@polo-ai/shared/connectors')
const { readConnectorInstances, removeConnectorInstance, upsertConnectorInstance } = await import('@polo-ai/shared/connectors/storage')
const { getSetupEntry } = await import('@polo-ai/shared/config')
const { createProductSpaceContextKey } = await import('@polo-ai/shared/product-spaces')
const { resetFeishuConnectorDriverForTests, getFeishuConnectorDriver } = await import('../connectors/feishu-data-plane')
const { resetFeishuChannelOrchestratorForTests } = await import('../connectors/feishu-channel-orchestrator')
const { feishuHomeDirName, feishuHomeRootForTests } = await import('../connectors/feishu-driver')
const { cancelAllConnectorSessions } = await import('../handlers/connectors')
const { registerAllRpcHandlers } = await import('../handlers/index')
import type { HandlerDeps } from '../handlers/handler-deps'

const ACCOUNT = 'acc-poo672-facade'
const SPACE = 'space-poo672-facade'
const WORKSPACE_ID = 'ws-poo672'

// ---------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------

interface PushRecord { channel: string; payload: Record<string, unknown> }

function makeFakeServer() {
  const pushes: PushRecord[] = []
  const server = {
    handle: (_channel: string, _fn: unknown) => {},
    push: (channel: string, _target: unknown, ...payload: unknown[]) => {
      pushes.push({ channel, payload: payload[0] as Record<string, unknown> })
    },
  }
  return { server, pushes }
}

/** 授权窗替身：只记 open（connect 批准路径的「窗口已开」断言用）。 */
function makeWindowManager() {
  const opened: Array<{ url: string; connectorId: string }> = []
  const windowManager = {
    openConnectorAuthWindow: (url: string, connectorId: string) => {
      opened.push({ url, connectorId })
    },
  }
  return { windowManager, opened }
}

function execCtx(scope = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: WORKSPACE_ID }): CapabilityExecutorContext {
  return { scope, projectId: null }
}

/**
 * 高危确认层替身（补丁 06 总闸契约的最小成立版）：拒绝 → 执行器根本
 * 不进（这正是「拒绝零副作用」的结构依据）；批准 → 直调执行器。
 * 真闸（调用方校验 → 计划模式拒写 → 确认 → 审计）归 C1 总闸链。
 */
async function invokeWithConfirm(executor: CapabilityExecutor, approved: boolean, ctx: CapabilityExecutorContext) {
  if (!approved) {
    return { ok: false as const, error: 'EXT_ACCESS_CONFIRM_DENIED', message: '用户拒绝了本次高危确认；未执行任何操作。' }
  }
  return executor({}, ctx)
}

/** Executable fake CLI under the resources base the default drivers resolve. */
function writeFakeCli(script: string): void {
  const dir = join(RESOURCES_BASE, 'resources', 'bin', `${process.platform}-${process.arch}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(FEISHU_CLI_PATH, script, { mode: 0o755 })
  chmodSync(FEISHU_CLI_PATH, 0o755)
}

const FEISHU_CONNECTED_CLI = `#!/bin/sh
case "$1 $2" in
  "config init")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake"}'
    exec sleep 30
    ;;
  "auth status")
    echo '{"authorized":true}'
    ;;
  *)
    exit 1
    ;;
esac
`

/**
 * login 阶段夹具（connectors-handler.isolated.ts 的 reopen 测试同款形状）：
 * `auth status --json` 答用户身份缺失 → driver 先发验证页 URL（授权窗由此
 * 打开）且会话保持活——「流程已启动、窗口已开、完成态靠轮询」的实况。
 */
const FEISHU_LOGIN_STAGE_CLI = `#!/bin/sh
case "$1 $2 $3" in
  "config init --new")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake"}'
    exec sleep 30
    ;;
  "auth login --domain")
    echo '{"verification_url":"https://open.feishu.cn/verify?code=fake"}'
    ;;
  "auth status --json")
    echo '{"appId":"c","identities":{"bot":{"status":"ready","available":true},"user":{"status":"missing","available":false}}}'
    ;;
esac
`

const FEISHU_CREDENTIAL = { type: 'connector' as const, accountId: ACCOUNT, spaceId: SPACE, connectorId: 'feishu' }

function feishuHome(): string {
  return join(feishuHomeRootForTests(), feishuHomeDirName(connectorInstanceKey(ACCOUNT, SPACE, 'feishu')))
}

/** status 测试用独立 space：connectedOnceAt 标记互不串场。 */
let statusSpaceSeq = 0

beforeEach(() => {
  resetFeishuConnectorDriverForTests({ cliPathOverride: FEISHU_CLI_PATH, retryBackoffInitialMs: 5 })
  resetFeishuChannelOrchestratorForTests()
  rmSync(join(TEMP_CONFIG_DIR, 'connectors', 'feishu-home'), { recursive: true, force: true })
  removeConnectorInstance(ACCOUNT, SPACE, 'feishu')
})

afterAll(async () => {
  await cancelAllConnectorSessions()
  rmSync(TEMP_CONFIG_DIR, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// status（AC-C5-5 / AC-C5-9）
// ---------------------------------------------------------------------------

describe('POO-672 facade: connector.feishu.status', () => {
  test('AC-C5-5/9: 无行 → data.state=disconnected 且无 instance', async () => {
    const { server } = makeFakeServer()
    const { status } = createConnectorLifecycleExecutors({}, server as never)
    const result = await status({}, execCtx())
    expect(result.ok).toBe(true)
    const data = (result as { ok: true; data: { state: string; instance?: unknown } }).data
    expect(data.state).toBe('disconnected')
    expect(data.instance).toBeUndefined()
  })

  test('AC-C5-5/9: connecting 行如实；connected 行如实', async () => {
    const { server } = makeFakeServer()
    const { status } = createConnectorLifecycleExecutors({}, server as never)
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'feishu', status: 'connecting' })
    const connecting = await status({}, execCtx())
    expect((connecting as { ok: true; data: { state: string } }).data.state).toBe('connecting')
    const connectingInstance = (connecting as { data: { instance?: { status: string } } }).data.instance
    expect(connectingInstance?.status).toBe('connecting')

    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'feishu', status: 'connected' })
    const connected = await status({}, execCtx())
    expect((connected as { data: { state: string } }).data.state).toBe('connected')
  })

  test('AC-C5-5 知情注明（非纯读）：首见已连接行经 status 写 connectedOnceAt', async () => {
    const space = `${SPACE}-once-${++statusSpaceSeq}`
    const { server } = makeFakeServer()
    const { status } = createConnectorLifecycleExecutors({}, server as never)
    upsertConnectorInstance(ACCOUNT, space, { connectorId: 'feishu', status: 'connected' })
    await status({}, execCtx({ accountId: ACCOUNT, productSpaceId: space, workspaceId: WORKSPACE_ID }))
    const key = createProductSpaceContextKey(ACCOUNT as never, space as never)
    expect(getSetupEntry(key).connectedOnceAt).toBeDefined()
    removeConnectorInstance(ACCOUNT, space, 'feishu')
  })

  test('入参校验：非空对象 → validation_error（不触 store）', async () => {
    const { server } = makeFakeServer()
    const { status } = createConnectorLifecycleExecutors({}, server as never)
    const result = await status({ unexpected: true }, execCtx())
    expect(result.ok).toBe(false)
    expect((result as { ok: false; error: string }).error).toBe('validation_error')
  })
})

// ---------------------------------------------------------------------------
// connect（AC-C5-2 批准 / AC-C5-3 拒绝 / fail closed）
// ---------------------------------------------------------------------------

describe('POO-672 facade: connector.feishu.connect', () => {
  test('AC-C5-2: 批准 → data={started:true,...}、行翻 connecting、授权窗打开（不等完成）', async () => {
    writeFakeCli(FEISHU_LOGIN_STAGE_CLI)
    const { server, pushes } = makeFakeServer()
    const { windowManager, opened } = makeWindowManager()
    const { connect } = createConnectorLifecycleExecutors({ windowManager } as never, server as never)
    const result = await invokeWithConfirm(connect, true, execCtx())
    expect(result.ok).toBe(true)
    const data = (result as { ok: true; data: { started: boolean; instance?: { status: string; connectorId: string } } }).data
    expect(data.started).toBe(true)
    // 返回时不等扫码完成：行已翻 connecting（流程已启动），完成态由 status 轮询。
    expect(data.instance?.connectorId).toBe('feishu')
    expect(data.instance?.status).toBe('connecting')
    const rows = readConnectorInstances(ACCOUNT, SPACE)
    expect(rows.some(row => row.connectorId === 'feishu' && row.status === 'connecting')).toBe(true)
    // connectors:changed 照常发（卡片自动刷新）。
    expect(pushes.some(p => p.channel === RPC_CHANNELS.connectors.CHANGED
      && (p.payload.instances as Array<{ status: string }>)?.some(i => i.status === 'connecting'))).toBe(true)
    // 授权窗异步打开（probe → 登录页）——轮询等待。
    let admitted = false
    for (let i = 0; i < 60 && !admitted; i++) {
      admitted = opened.some(c => c.connectorId === 'feishu')
      if (!admitted) await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(admitted).toBe(true)
    // 卫生：断开活会话（关掉驱动轮询）。
    const { disconnect } = createConnectorLifecycleExecutors({ windowManager } as never, server as never)
    await disconnect({}, execCtx())
  })

  test('AC-C5-3: 拒绝 → 零副作用（无窗口、无行、无 push、无活会话）', async () => {
    writeFakeCli(FEISHU_CONNECTED_CLI)
    const { server, pushes } = makeFakeServer()
    const { windowManager, opened } = makeWindowManager()
    const { connect } = createConnectorLifecycleExecutors({ windowManager } as never, server as never)
    const result = await invokeWithConfirm(connect, false, execCtx())
    expect(result.ok).toBe(false)
    expect((result as { ok: false; error: string }).error).toBe('EXT_ACCESS_CONFIRM_DENIED')
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'feishu')).toBe(false)
    expect(opened).toHaveLength(0)
    expect(pushes).toHaveLength(0)
    expect(getFeishuConnectorDriver().hasActiveSession(ACCOUNT, SPACE)).toBe(false)
  })

  test('无窗口管理器 fail closed：批准后仍 EXT_ACCESS_CONFIRM_UNAVAILABLE、零副作用', async () => {
    writeFakeCli(FEISHU_CONNECTED_CLI)
    const { server, pushes } = makeFakeServer()
    const { connect } = createConnectorLifecycleExecutors({}, server as never)
    const result = await invokeWithConfirm(connect, true, execCtx())
    expect(result.ok).toBe(false)
    expect((result as { ok: false; error: string }).error).toBe('EXT_ACCESS_CONFIRM_UNAVAILABLE')
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'feishu')).toBe(false)
    expect(pushes).toHaveLength(0)
    expect(getFeishuConnectorDriver().hasActiveSession(ACCOUNT, SPACE)).toBe(false)
  })

  test('入参校验：非对象入参 → validation_error（零副作用）', async () => {
    const { server, pushes } = makeFakeServer()
    const { windowManager, opened } = makeWindowManager()
    const { connect } = createConnectorLifecycleExecutors({ windowManager } as never, server as never)
    const bad = await connect(42, execCtx())
    expect(bad.ok).toBe(false)
    expect((bad as { ok: false; error: string }).error).toBe('validation_error')
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'feishu')).toBe(false)
    expect(opened).toHaveLength(0)
    expect(pushes).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// disconnect（AC-C5-4）
// ---------------------------------------------------------------------------

describe('POO-672 facade: connector.feishu.disconnect', () => {
  test('AC-C5-4: 批准 → 凭据删除、实例行移除、实例目录烧掉、CHANGED push', async () => {
    const { server, pushes } = makeFakeServer()
    const { disconnect } = createConnectorLifecycleExecutors({}, server as never)
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'feishu', status: 'connected' })
    await getCredentialManager().set(FEISHU_CREDENTIAL, { value: 'poo672-secret' })
    mkdirSync(feishuHome(), { recursive: true })
    expect(existsSync(feishuHome())).toBe(true)

    const result = await invokeWithConfirm(disconnect, true, execCtx())
    expect(result.ok).toBe(true)
    expect((result as { ok: true; data: { disconnected: boolean } }).data.disconnected).toBe(true)
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'feishu')).toBe(false)
    expect(await getCredentialManager().get(FEISHU_CREDENTIAL)).toBeNull()
    expect(existsSync(feishuHome())).toBe(false)
    expect(pushes.some(p => p.channel === RPC_CHANNELS.connectors.CHANGED
      && !(p.payload.instances as Array<{ connectorId: string }>)?.some(i => i.connectorId === 'feishu'))).toBe(true)
  })

  test('AC-C5-4 拒绝半边：行与凭据原样（拆除链不进）', async () => {
    const { server } = makeFakeServer()
    const { disconnect } = createConnectorLifecycleExecutors({}, server as never)
    upsertConnectorInstance(ACCOUNT, SPACE, { connectorId: 'feishu', status: 'connected' })
    await getCredentialManager().set(FEISHU_CREDENTIAL, { value: 'poo672-secret' })
    mkdirSync(feishuHome(), { recursive: true })

    const result = await invokeWithConfirm(disconnect, false, execCtx())
    expect(result.ok).toBe(false)
    expect(readConnectorInstances(ACCOUNT, SPACE).some(row => row.connectorId === 'feishu' && row.status === 'connected')).toBe(true)
    expect((await getCredentialManager().get(FEISHU_CREDENTIAL))?.value).toBe('poo672-secret')
    expect(existsSync(feishuHome())).toBe(true)

    // 卫生：批准路径清场。
    await disconnect({}, execCtx())
  })
})

// ---------------------------------------------------------------------------
// 接线（AC-C5-6 接线半边 / AC-C5-8 deps 来源唯一）
// ---------------------------------------------------------------------------

/** registration.test.ts 同款最小 deps 替身（域 C 装配行只需要 deps 是同一对象）。 */
function createMockDeps(): HandlerDeps {
  return {
    sessionManager: {} as HandlerDeps['sessionManager'],
    platform: {
      appRootPath: '',
      resourcesPath: '',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: console,
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    } as unknown as HandlerDeps['platform'],
    windowManager: {} as HandlerDeps['windowManager'],
    browserPaneManager: {
      onStateChange: () => {},
      onRemoved: () => {},
      onInteracted: () => {},
      onElementPickerEvent: () => {},
      onDownloadEvent: () => {},
      onAgentControlActivated: () => {},
      onAreaShortcut: () => {},
      onOpenLinkInNewTab: () => {},
      onFindResult: () => {},
    } as unknown as NonNullable<HandlerDeps['browserPaneManager']>,
    oauthFlowStore: {
      store: () => {},
      getByState: () => null,
      remove: () => {},
      cleanup: () => {},
      dispose: () => {},
      size: 0,
    } as unknown as HandlerDeps['oauthFlowStore'],
  }
}

function createWiringMockServer() {
  return {
    handle: () => {},
    push() {},
    async invokeClient() {},
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
}

describe('POO-672 facade: wiring (AC-C5-6 接线半边 / AC-C5-8)', () => {
  test('AC-C5-6: registerAllRpcHandlers 把三执行器注册进 C1 注册表（CLI 直调路径可达）', () => {
    registerAllRpcHandlers(createWiringMockServer() as never, createMockDeps())
    const ids = registeredCapabilityExecutorIds()
    expect(ids).toContain(CONNECTOR_FEISHU_STATUS_CAPABILITY_ID)
    expect(ids).toContain(CONNECTOR_FEISHU_CONNECT_CAPABILITY_ID)
    expect(ids).toContain(CONNECTOR_FEISHU_DISCONNECT_CAPABILITY_ID)
  })

  test('AC-C5-6: 全量总闸对已登记 id 先走 cli 配对复核（本文件未装 gate deps → EXT_ACCESS_DISABLED，非 UNKNOWN，注册表同源可辨）', async () => {
    const known = await invokeCapability({
      id: CONNECTOR_FEISHU_STATUS_CAPABILITY_ID,
      args: {},
      caller: { kind: 'cli', pairId: 'pair-poo672', clientId: 'cli-poo672' },
      confirm: { kind: 'app-level' },
    })
    expect(known.ok).toBe(false)
    // 换基重钉（POO-668 二轮 P1-1）：骨架期注册表在配对复核之前先回
    // CAPABILITY_UNAVAILABLE；全量总闸把 cli 配对复核放在执行器解析之后
    // ——未装 pairStore 即 EXT_ACCESS_DISABLED。下面的 UNKNOWN 对照不变，
    // 「已登记 id 与未登记 id 经注册表可辨」的意图保持。
    expect((known as { ok: false; error: string }).error).toBe('EXT_ACCESS_DISABLED')
    // 对照：未登记 id → CAPABILITY_UNKNOWN（证明上面走的是注册表解析）。
    const unknown = await invokeCapability({
      id: 'connector.feishu.nonexistent',
      args: {},
      caller: { kind: 'cli', pairId: 'pair-poo672', clientId: 'cli-poo672' },
      confirm: { kind: 'app-level' },
    })
    expect((unknown as { ok: false; error: string }).error).toBe('EXT_ACCESS_CAPABILITY_UNKNOWN')
  })

  test('AC-C5-8: 装配幂等——同进程二次 registerAllRpcHandlers 不抛、三 id 各注册一次', () => {
    registerAllRpcHandlers(createWiringMockServer() as never, createMockDeps())
    const ids = registeredCapabilityExecutorIds().filter(id => id.startsWith('connector.feishu.'))
    expect(ids).toHaveLength(3)
  })
})
