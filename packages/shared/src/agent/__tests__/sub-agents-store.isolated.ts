/**
 * POO-610（C3）— 用户自建子智能体设备级存储·隔离套件（sub-agents-store）
 *
 * 为什么是 isolated：存储纪律要求**逐文件进程**执行（POLO_AI_CONFIG_DIR 在
 * 模块加载前换到一次性目录；泳道 sweep 以 --isolate 逐文件进程执行，模块
 * 顶部的 env 突变不跨文件串味）。本文件钉生命周期闭环与防误写铁律（场景
 * 号按卡面：SA-C3-04 重启、SA-C3-11 四道防误写）：建、改、停、删各一次后，
 * 「重启进程」＝重新直读磁盘（进程内快照清空后经 store 读侧走盘上真相），
 * 文件内容与最后一次操作一致；损坏文件拒写不重建、storeState 上报、字节
 * 不变。连跑 ≥3 次全绿为门禁口径（r2 ③ C3 测试写法；本文件的每次独立进
 * 程运行即一次「重启」）。
 *
 * 每个写用例结束断言存储文件路径在临时目录内（绝不触碰真实 ~/.polo-ai）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 隔离纪律：config 目录在 import 前换到一次性目录。
const originalConfigDir = process.env.POLO_AI_CONFIG_DIR
const tempConfigDir = mkdtempSync(join(tmpdir(), 'sub-agents-store-isolated-'))
process.env.POLO_AI_CONFIG_DIR = tempConfigDir

const {
  deleteUserSubAgent,
  getUserSubAgentsStorePath,
  listUserSubAgents,
  resetUserSubAgentStoreForTests,
  saveUserSubAgent,
  setUserSubAgentEnabled,
} = await import('@polo-ai/shared/agent/delegate/library/user-store')
type SaveUserSubAgentInput = import('@polo-ai/shared/agent/delegate/library/user-store').SaveUserSubAgentInput

function draft(overrides: Partial<SaveUserSubAgentInput> = {}): SaveUserSubAgentInput {
  return {
    name: '合同核对员',
    description: '逐条核对合同条款的引用与数字',
    tier: 'gatekeeper',
    tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] },
    brief: 'Check every citation and figure in the contract.',
    enabled: true,
    expectedRevision: 0,
    ...overrides,
  }
}

/** 直读盘上 JSON（绕过进程内快照——「重启进程」后的真相）。 */
function readDiskFile(): Record<string, unknown> {
  return JSON.parse(readFileSync(getUserSubAgentsStorePath(), 'utf8')) as Record<string, unknown>
}

function assertStorePathInSandbox(): void {
  expect(getUserSubAgentsStorePath().startsWith(tempConfigDir)).toBe(true)
}

beforeAll(() => {
  mkdirSync(tempConfigDir, { recursive: true, mode: 0o700 })
})

afterAll(() => {
  if (originalConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = originalConfigDir
  resetUserSubAgentStoreForTests()
  rmSync(tempConfigDir, { recursive: true, force: true })
})

beforeEach(() => {
  resetUserSubAgentStoreForTests()
  try {
    rmSync(getUserSubAgentsStorePath(), { force: true })
  } catch {}
})

describe('sub-agents-store（隔离）— 生命周期闭环（SA-C3-04）', () => {
  it('建 → 改 → 停 → 删各一次：每步后直读磁盘，文件与最后一次操作一致；权限 0o600', () => {
    // 建。
    const created = saveUserSubAgent(draft())
    expect(created.ok).toBe(true)
    if (!created.ok) return
    let disk = readDiskFile()
    expect(disk.revision).toBe(1)
    expect((disk.agents as unknown[]).length).toBe(1)
    expect((disk.agents as Array<Record<string, unknown>>)[0]!.name).toBe('合同核对员')
    expect(statSync(getUserSubAgentsStorePath()).mode & 0o777).toBe(0o600)
    assertStorePathInSandbox()

    // 改（保留 id/createdAt，名字与说明更新）。
    const updated = saveUserSubAgent(draft({
      id: created.agent.id,
      name: '合同核对员（改）',
      description: '改后的一句话说明',
      expectedRevision: 1,
    }))
    expect(updated.ok).toBe(true)
    disk = readDiskFile()
    expect(disk.revision).toBe(2)
    const rowAfterUpdate = (disk.agents as Array<Record<string, unknown>>)[0]!
    expect(rowAfterUpdate.name).toBe('合同核对员（改）')
    expect(rowAfterUpdate.id).toBe(created.agent.id)
    expect(rowAfterUpdate.createdAt).toBe(created.agent.createdAt)

    // 停。
    setUserSubAgentEnabled({ id: created.agent.id, enabled: false, expectedRevision: 2 })
    disk = readDiskFile()
    expect(disk.revision).toBe(3)
    expect((disk.agents as Array<Record<string, unknown>>)[0]!.enabled).toBe(false)

    // 「重启进程」：清进程内快照后重读——读侧走盘上真相，与最后一次操作一致。
    resetUserSubAgentStoreForTests()
    const afterRestart = listUserSubAgents()
    expect(afterRestart.storeState).toBe('ok')
    expect(afterRestart.revision).toBe(3)
    expect(afterRestart.agents).toHaveLength(1)
    expect(afterRestart.agents[0]!.enabled).toBe(false)
    expect(afterRestart.agents[0]!.name).toBe('合同核对员（改）')
    expect(afterRestart.agents[0]!.source).toBe('user')

    // 删。
    const deleted = deleteUserSubAgent({ id: created.agent.id, expectedRevision: 3 })
    expect(deleted.revision).toBe(4)
    disk = readDiskFile()
    expect(disk.revision).toBe(4)
    expect(disk.agents).toEqual([])
    resetUserSubAgentStoreForTests()
    expect(listUserSubAgents()).toEqual({ agents: [], revision: 4, storeState: 'ok' })
    assertStorePathInSandbox()
  })

  it('损坏文件拒写不重建：storeState=corrupt 上报、字节不变；修好（外部重写）后恢复（SA-C3-11）', () => {
    const created = saveUserSubAgent(draft())
    expect(created.ok).toBe(true)
    // 外部写坏（模拟盘损坏——store 自身从不写坏）。
    writeFileSync(getUserSubAgentsStorePath(), '{corrupted', 'utf8')
    const bytesBefore = readFileSync(getUserSubAgentsStorePath(), 'utf8')
    // 读侧上报状态（C5a 的 storeState 出参来源）。
    expect(listUserSubAgents()).toEqual({ agents: [], revision: 0, storeState: 'corrupt' })
    // 四道防误写之一：拒写（抛错）、不重建（字节不变）。
    expect(() => saveUserSubAgent(draft({ expectedRevision: 1 }))).toThrow()
    expect(() => setUserSubAgentEnabled({ id: 'usr_x', enabled: true, expectedRevision: 1 })).toThrow()
    expect(() => deleteUserSubAgent({ id: 'usr_x', expectedRevision: 1 })).toThrow()
    expect(readFileSync(getUserSubAgentsStorePath(), 'utf8')).toBe(bytesBefore)
    assertStorePathInSandbox()
    // 修复态（合法空档 v2）：外部重写后进程内快照穿透到盘，恢复可写。
    writeFileSync(getUserSubAgentsStorePath(), `${JSON.stringify({ v: 2, kind: 'user-sub-agents', revision: 0, updatedAt: 0, agents: [] })}\n`, 'utf8')
    resetUserSubAgentStoreForTests()
    const recovered = saveUserSubAgent(draft({ name: '修复后新建' }))
    expect(recovered.ok).toBe(true)
    expect(listUserSubAgents().agents.map(def => def.name)).toEqual(['修复后新建'])
    assertStorePathInSandbox()
  })

  it('v≠2 / kind 不符档拒写（storeState=unusable）；revision conflict 字节不变（SA-C3-11）', () => {
    writeFileSync(getUserSubAgentsStorePath(), JSON.stringify({ v: 1, kind: 'user-sub-agents', revision: 0, updatedAt: 0, agents: [] }), 'utf8')
    const bytesBefore = readFileSync(getUserSubAgentsStorePath(), 'utf8')
    expect(listUserSubAgents().storeState).toBe('unusable')
    expect(() => saveUserSubAgent(draft())).toThrow()
    expect(readFileSync(getUserSubAgentsStorePath(), 'utf8')).toBe(bytesBefore)
    // v2 合法档：expectedRevision 不等 → revision_conflict，字节不变。
    writeFileSync(getUserSubAgentsStorePath(), JSON.stringify({ v: 2, kind: 'user-sub-agents', revision: 7, updatedAt: 1, agents: [] }), 'utf8')
    resetUserSubAgentStoreForTests()
    const bytesV2 = readFileSync(getUserSubAgentsStorePath(), 'utf8')
    expect(() => saveUserSubAgent(draft({ expectedRevision: 0 }))).toThrow()
    expect(readFileSync(getUserSubAgentsStorePath(), 'utf8')).toBe(bytesV2)
    expect(listUserSubAgents()).toEqual({ agents: [], revision: 7, storeState: 'ok' })
    assertStorePathInSandbox()
  })
})
