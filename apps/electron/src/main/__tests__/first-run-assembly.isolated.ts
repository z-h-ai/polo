/**
 * POO-260 批 3 终轮 P2-b — the first-insight ASSEMBLY gate:
 * `maybeStartFirstInsightRun` returns false WITHOUT starting the engine when
 * the space is frozen（已登录＋运营开＝legacyNotesFrozen）and the memory
 * channel is inactive（开关缓存未知/关）——此前引擎照常搜连接器＋调 mini＋
 * reserveRun、写入却 no-op，两个自动触发源每次重试直到 2 次额度耗尽，该空间
 * 首识永远不会再经记忆链路入库（终轮复查实测）。额度留给通道接通后。
 *
 * 真存储面（POO_AI_CONFIG_DIR 受控目录）：setAdminPersonalMemory 开、开关
 * 缓存三态各一例；引擎启动用记录桩钉死（未启动＝零模型调用、零额度消耗）。
 */
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const ACCOUNT = 'acc-frozen-gate'
const SPACE = 'space-frozen-gate'

let engineStarted = 0

// 引擎桩：maybeStartFirstInsightRun 内部直接调 startFirstInsightRun——桩在
// 装配模块首次求值前钉住（bun mock.module 全局生效）。
mock.module('../connectors/first-insight-engine', () => ({
  startFirstInsightRun: () => {
    engineStarted += 1
    return { cancel: () => {}, done: Promise.resolve('done' as const) }
  },
}))
mock.module('../connectors/feishu-data-plane', () => ({
  createFeishuConnectorDataPlane: () => ({
    feishuConnected: () => true,
    feishuSearch: async () => ({ ok: true as const, hits: [{ title: '部署清单' }] }),
  }),
}))
mock.module('../connectors/dingtalk-data-plane', () => ({
  createDingtalkConnectorDataPlane: () => ({ dingtalkConnected: () => false, dingtalkSearch: async () => ({ ok: true as const, hits: [] }) }),
}))
mock.module('../connectors/wecom-data-plane', () => ({
  createWecomConnectorDataPlane: () => ({ wecomConnected: () => false, wecomSearch: async () => ({ ok: true as const, hits: [] }) }),
}))

const configDir = mkdtempSync(join(tmpdir(), 'poo260-frozen-gate-'))
process.env.POLO_AI_CONFIG_DIR = configDir

const { saveConfig, setAdminPersonalMemory, setMemorySpaceSwitch } = await import('@polo-ai/shared/config')
const { createProductSpaceContextKey } = await import('@polo-ai/shared/product-spaces')
const { maybeStartFirstInsightRun } = await import('../handlers/first-run')

const contextKey = createProductSpaceContextKey(ACCOUNT as import('@polo-ai/shared/product-spaces').AccountId, SPACE as import('@polo-ai/shared/product-spaces').ProductSpaceId)

const triple = { accountId: ACCOUNT, productSpaceId: SPACE, workspaceId: undefined } as unknown as Parameters<typeof maybeStartFirstInsightRun>[0]['triple']

const smStub = {
  getSessions: () => [],
  runHeadlessCompletion: async () => { throw new Error('engine must not run') },
} as unknown as import('../handlers/handler-deps').HandlerDeps['sessionManager']

const runs = new Map()

beforeEach(() => {
  engineStarted = 0
  runs.clear()
  // 终轮 P2-b 修正：updateStoredConfig 对不存在的 config.json 是静默 no-op
  // （fresh install）——先落一份基础 config 再写开关面。
  saveConfig({ workspaces: [] } as never)
  setAdminPersonalMemory(true)
  setMemorySpaceSwitch(contextKey, { enabled: true, fetchedAt: Date.now() })
})

describe('POO-260 批 3 终轮 P2-b — frozen＋通道未接通不启动首识引擎', () => {
  it('已登录＋运营开＋开关缓存为关 → return false：不启动、不烧额度', () => {
    setMemorySpaceSwitch(contextKey, { enabled: false, fetchedAt: Date.now() })
    const started = maybeStartFirstInsightRun({ server: {} as never, sessionManager: smStub, triple, runs })
    expect(started).toBe(false)
    expect(engineStarted).toBe(0)
    expect(runs.size).toBe(0)
  })

  it('已登录＋运营开＋开关缓存未知（无缓存行）→ 同样不启动', () => {
    // 未知态＝无缓存行（memoryChannelActiveFor 读 ?.enabled === true → false）。
    saveConfig({ workspaces: [] } as never)
    setAdminPersonalMemory(true)
    const started = maybeStartFirstInsightRun({ server: {} as never, sessionManager: smStub, triple, runs })
    expect(started).toBe(false)
    expect(engineStarted).toBe(0)
  })

  it('通道接通（开关缓存为开）→ 正常启动（对照）', () => {
    setMemorySpaceSwitch(contextKey, { enabled: true, fetchedAt: Date.now() })
    const started = maybeStartFirstInsightRun({ server: {} as never, sessionManager: smStub, triple, runs })
    expect(started).toBe(true)
    expect(engineStarted).toBe(1)
  })
})

// 目录与 config-defaults.json 全程只建一次（ensureConfigDir 从 bundled asset
// 复制；每用例删会让后续 saveConfig 拿不到默认面）——清理挪到 afterAll。
afterAll(() => {
  rmSync(configDir, { recursive: true, force: true })
})
