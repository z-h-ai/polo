import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RpcServer } from '@polo-ai/server-core/transport'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'

// Isolate the config store BEFORE anything in this file's import graph can
// capture CONFIG_DIR (same pattern as tab-browser.isolated.ts): the personal
// layer files must land in a throwaway POLO_AI_CONFIG_DIR, not in the
// developer's real ~/.polo-ai. The workspace root is a second throwaway dir
// standing in for the calling window's workspace (project-layer files).
// Everything that reads CONFIG_DIR at module load (store/diag-log) is
// imported dynamically below, after the env swap.
const originalConfigDir = process.env.POLO_AI_CONFIG_DIR
const tempConfigDir = mkdtempSync(join(tmpdir(), 'brain-library-rpc-config-'))
const tempWorkspaceRoot = mkdtempSync(join(tmpdir(), 'brain-library-rpc-ws-'))
process.env.POLO_AI_CONFIG_DIR = tempConfigDir

type Handler = (
  context: { clientId: string; webContentsId: number | null; signal: AbortSignal },
  ...args: unknown[]
) => unknown

const trustedAccount = 'account-trusted'
const fenceSpace = 'space-fence'
const WORKSPACE_ID = 'ws-a'
const PROJECT_ID = 'prj_223e4567-e89b-12d3-a456-426614174000'

const { registerBrainLibraryHandlers } = await import('../brain-library')
const { saveDeposit, listAgents, personalLibraryFilePath } = await import('@polo-ai/shared/agent/delegate/library/store')
const { disableDiagLog, enableDiagLog, onDiagEvent } = await import('@polo-ai/shared/diagnostics/diag-log')
const {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
  setRuntimeOfflineReadOnly,
  setRuntimeProductSpaceRestricted,
} = await import('@polo-ai/server-core/runtime/product-space-executions')
const { setTrustedProductSpaceAccountProvider } = await import(
  '@polo-ai/server-core/handlers/rpc/trusted-product-space-account'
)

const PERSONAL_SCOPE = { accountId: trustedAccount, productSpaceId: fenceSpace, workspaceId: WORKSPACE_ID }
const PROJECT_SCOPE = { ...PERSONAL_SCOPE, projectId: PROJECT_ID }

/** 沉淀一条最小证据的条目（saveDeposit 的写侧校验要求可分桶名 + 证据形状）；now 可控 createdAt（排序断言用）。 */
function deposit(layer: 'personal' | 'project', title: string, now?: number): string {
  const outcome = saveDeposit({
    layer,
    ...(layer === 'project' ? { scope: PROJECT_SCOPE, workspaceRoot: tempWorkspaceRoot } : { scope: PERSONAL_SCOPE }),
    title,
    capability: 'read',
    tier: 'runner',
    evidence: {
      trigger: 'repeat',
      completedCount: 6,
      sessionCount: 3,
      windowDays: 30,
      sampleTitles: [title],
    },
    ...(now !== undefined ? { now } : {}),
  })
  if (outcome.status !== 'created') throw new Error(`fixture deposit skipped: ${JSON.stringify(outcome)}`)
  return outcome.agent.id
}

describe('brain-library management RPC (Main-derived window scope)', () => {
  const handlers = new Map<string, Handler>()
  const context = {
    clientId: 'renderer',
    webContentsId: 1 as number | null,
    signal: new AbortController().signal,
  }
  let diagRecords: Array<Record<string, unknown>>
  let offDiag: (() => void) | undefined

  // diag 写入器默认 inert；在沙箱目录开启并用 onDiagEvent 捕获（afterAll
  // 关掉——门禁/参数错误路径不得产生 brain_library_write）。
  beforeAll(() => {
    enableDiagLog({ filePath: join(tempConfigDir, 'logs', 'diag.log') })
  })

  beforeEach(() => {
    handlers.clear()
    const server = {
      handle(channel: string, handler: Handler) {
        handlers.set(channel, handler)
      },
      push() {},
      async invokeClient() {
        return null
      },
    } as unknown as RpcServer
    registerBrainLibraryHandlers(server, {
      windowManager: {
        getWorkspaceForWindow: (webContentsId: number) => (webContentsId === 1 ? WORKSPACE_ID : null),
      },
      sessionManager: {
        getWorkspaces: () => [{ id: WORKSPACE_ID, rootPath: tempWorkspaceRoot }],

      },
    })
    setTrustedProductSpaceAccountProvider(async () => trustedAccount)
    setRuntimeActiveProductSpace(fenceSpace)
    setRuntimeActiveProductSpaceAccount(trustedAccount)
    setRuntimeOfflineReadOnly(false)
    setRuntimeProductSpaceRestricted(fenceSpace, false)
    mkdirSync(tempWorkspaceRoot, { recursive: true, mode: 0o700 })
    diagRecords = []
    offDiag = onDiagEvent(record => diagRecords.push(record as unknown as Record<string, unknown>))
  })

  afterEach(() => {
    offDiag?.()
  })

  function brainWrites(): Array<Record<string, unknown>> {
    return diagRecords.filter(record => record.event === 'brain_library_write')
  }

  it('list 出参形状：先沉淀再断言，沉淀/内置各钉精确键集，无 tier/型号；内置带 i18n 标签键', async () => {
    // F 审查收口（P2-2）：先沉淀（两层各一条）再断言——形状检查覆盖
    // toDepositSummaries 的真实投影，而不是对空数组空转。
    deposit('personal', '形状条目-个人')
    deposit('project', '形状条目-项目')
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const result = (await list(context, { projectId: PROJECT_ID })) as {
      depositEnabled: boolean
      builtin: Array<Record<string, unknown>>
      personal: Array<Record<string, unknown>>
      project: Array<Record<string, unknown>> | null
    }
    expect(result.depositEnabled).toBe(false) // 沙箱无 delegate 策略 → 关
    // 内置条目：精确 6 键（含 labelKey）；labelKey 钉精确两键（键面契约，
    // 文案在渲染端 i18n 资源——卡 G 消费）。
    expect(result.builtin.length).toBe(2)
    for (const entry of result.builtin) {
      expect([...Object.keys(entry)].sort()).toEqual(['capability', 'createdAt', 'id', 'labelKey', 'layer', 'name'])
      expect(entry.layer).toBe('builtin')
    }
    expect([...result.builtin.map(entry => entry.labelKey as string)].sort())
      .toEqual(['brainLibrary.builtin.general', 'brainLibrary.builtin.scout'])
    // 沉淀条目：精确 6 键（capability,createdAt,evidence,id,layer,name）—
    // evidence 在键集里，即 toDepositSummaries 的证据投影被真实断言覆盖；
    // tier/型号/费用不出现在任何出参（Plan §3 管理面约束）。
    expect(result.personal.length).toBeGreaterThan(0)
    expect(result.project).not.toBeNull()
    expect(result.project!.length).toBeGreaterThan(0)
    for (const summary of [...result.personal, ...result.project!]) {
      expect([...Object.keys(summary)].sort()).toEqual(['capability', 'createdAt', 'evidence', 'id', 'layer', 'name'])
      expect(JSON.stringify(summary)).not.toContain('"tier"')
      expect(JSON.stringify(summary)).not.toContain('"model"')
    }
    // 登录态、非项目请求（无 projectId）：出参 project === null。
    const personalResult = (await list(context)) as { project: unknown[] | null }
    expect(personalResult.project).toBeNull()
  })

  it('管理面层内顺序：层内 createdAt 降序（新在前），同刻 id 升序兜底', async () => {
    // F 审查收口（P2-1）：listBrainLibraryEntriesForManagement 按层内
    // createdAt 降序排序（与文档三处同口径）；now 显式可控。
    const base = 1_700_000_000_000
    const older = deposit('personal', '顺序-旧', base)
    const newer = deposit('personal', '顺序-新', base + 60_000)
    const tieOne = deposit('project', '顺序-同刻甲', base)
    const tieTwo = deposit('project', '顺序-同刻乙', base)
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const result = (await list(context, { projectId: PROJECT_ID })) as {
      personal: Array<{ id: string }>
      project: Array<{ id: string }>
    }
    // 个人层：base+60s 的条目排在 base 之前（降序）。先前用例留有真实时间
    // 戳条目（比 base 新、排最前），所以断相对顺序而非全量序列。
    const personalIds = result.personal.map(entry => entry.id)
    expect(personalIds.indexOf(newer)).toBeGreaterThanOrEqual(0)
    expect(personalIds.indexOf(older)).toBeGreaterThanOrEqual(0)
    expect(personalIds.indexOf(newer)).toBeLessThan(personalIds.indexOf(older))
    // 项目层：同毫秒沉淀的两条按 id 升序（确定序，不依赖文件行序）。
    const projectIds = result.project.map(entry => entry.id)
    expect(projectIds).toContain(tieOne)
    expect(projectIds).toContain(tieTwo)
    const [firstTie, secondTie] = [tieOne, tieTwo].sort()
    expect(projectIds.indexOf(firstTie!)).toBeLessThan(projectIds.indexOf(secondTie!))
  })

  it('resolver 排序去重经 RPC 出参成立：跨层同名项目层遮个人层', async () => {
    const personalOnly = deposit('personal', '整理纪要')
    const shadowed = deposit('personal', '同名遮蔽')
    const shadowing = deposit('project', '同名遮蔽')
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const result = (await list(context, { projectId: PROJECT_ID })) as {
      personal: Array<{ id: string; name: string; layer: string }>
      project: Array<{ id: string; name: string; layer: string }>
    }
    // 项目层遮个人层：同名条目只在 project 出参里（与 resolver/目录同一把
    // 尺）——个人层出参没有该名的任何条目，项目层恰一条（先前的用例会在
    // 两层各留别的条目，断相对语义不断全量序列）。
    expect(result.project.filter(entry => entry.name === '同名遮蔽').map(entry => entry.id)).toEqual([shadowing])
    expect(result.personal.some(entry => entry.name === '同名遮蔽')).toBe(false)
    expect(result.personal.some(entry => entry.id === personalOnly)).toBe(true)
    // 个人层条目仍在自己的文件里（遮蔽只影响可见视图，不删数据）。
    expect(listAgents('personal', PERSONAL_SCOPE).some(entry => entry.id === shadowed)).toBe(true)
  })

  it('delete 成功后活读即时生效；not-found 与内置不可删分开', async () => {
    const id = deposit('personal', '待删除条目')
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const del = handlers.get(RPC_CHANNELS.brainLibrary.DELETE)!
    await del(context, { layer: 'personal', id })
    const after = (await list(context)) as { personal: Array<{ id: string }> }
    expect(after.personal.some(entry => entry.id === id)).toBe(false)
    // 条目不存在 → NOT_FOUND（含损坏档同码——store 读三态折叠）。
    await expect(del(context, { layer: 'personal', id })).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_NOT_FOUND' })
    // 内置条目不可删（可分类的码，不落 not-found）。
    await expect(del(context, { layer: 'personal', id: 'builtin:scout' }))
      .rejects.toMatchObject({ code: 'BRAIN_LIBRARY_BUILTIN_UNDELETABLE' })
    expect(brainWrites()).toEqual([]) // 门禁/数据态拒绝都不是写失败
  })

  it('项目层删除成功：写墓碑后 list 即时生效（F 审查 P2-4）', async () => {
    const id = deposit('project', '项目层待删条目')
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const del = handlers.get(RPC_CHANNELS.brainLibrary.DELETE)!
    const before = (await list(context, { projectId: PROJECT_ID })) as { project: Array<{ id: string }> | null }
    expect(before.project?.some(entry => entry.id === id)).toBe(true)
    await del(context, { layer: 'project', id, projectId: PROJECT_ID })
    const after = (await list(context, { projectId: PROJECT_ID })) as { project: Array<{ id: string }> | null }
    expect(after.project?.some(entry => entry.id === id)).toBe(false)
    // store 侧：条目移出 agents（墓碑在 dismissed，同键不再沉淀——引擎侧
    // 契约由 store/引擎测试钉）；先前的用例在项目层留有别的条目，断删除
    // 的那条不在即可。
    expect(listAgents('project', PROJECT_SCOPE, tempWorkspaceRoot).some(entry => entry.id === id)).toBe(false)
    expect(brainWrites()).toEqual([]) // 成功删除不是写失败
  })

  it('离线只读删拒；活动空间受限删拒；门禁全开后照常成功', async () => {
    const id = deposit('personal', '只读态条目')
    const del = handlers.get(RPC_CHANNELS.brainLibrary.DELETE)!
    setRuntimeOfflineReadOnly(true)
    await expect(del(context, { layer: 'personal', id })).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_OFFLINE_READ_ONLY' })
    setRuntimeOfflineReadOnly(false)
    setRuntimeProductSpaceRestricted(fenceSpace, true)
    await expect(del(context, { layer: 'personal', id })).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_SPACE_READ_ONLY' })
    setRuntimeProductSpaceRestricted(fenceSpace, false)
    await expect(del(context, { layer: 'personal', id })).resolves.toBeUndefined()
    expect(brainWrites()).toEqual([])
  })

  it('入参形状非法（projectId/载荷）→ 参数错误，不落 diag（调用方输入不制造噪声）', async () => {
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const del = handlers.get(RPC_CHANNELS.brainLibrary.DELETE)!
    await expect(list(context, { projectId: '../../etc/passwd' })).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_INVALID_REQUEST' })
    await expect(del(context, { layer: 'project', id: 'dep_x', projectId: 'not-a-prj' }))
      .rejects.toMatchObject({ code: 'BRAIN_LIBRARY_INVALID_REQUEST' })
    // 同码收口请求载荷形状错误（F 审查 P3-1：INVALID_PROJECT_ID → 通用
    // INVALID_REQUEST，码不再谎称只有 projectId 会错）。
    await expect(del(context, { layer: 'whichever', id: 'dep_x' })).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_INVALID_REQUEST' })
    expect(brainWrites()).toEqual([])
  })

  it('三元组抛错（栅未提交/窗口无工作区）list+delete 都失败且不落 diag', async () => {
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const del = handlers.get(RPC_CHANNELS.brainLibrary.DELETE)!
    // 栅未提交（signed-in 但 fence 缺失）——tab-browser 姿态的 fail-closed。
    setRuntimeActiveProductSpace(null)
    await expect(list(context)).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_SCOPE_REQUIRED' })
    await expect(del(context, { layer: 'personal', id: 'dep_x' })).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_SCOPE_REQUIRED' })
    // 调用窗口无信任工作区映射。
    setRuntimeActiveProductSpace(fenceSpace)
    context.webContentsId = null
    await expect(list(context)).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_SCOPE_REQUIRED' })
    await expect(del(context, { layer: 'personal', id: 'dep_x' })).rejects.toMatchObject({ code: 'BRAIN_LIBRARY_SCOPE_REQUIRED' })
    context.webContentsId = 1
    // 门禁拒绝不是写失败：无任何 brain_library_write。
    expect(brainWrites()).toEqual([])
  })

  it('getWorkspaces 无映射：项目层 list 与 delete 都落 SCOPE_REQUIRED，不落 diag（F 审查 P2-4）', async () => {
    // 独立注册一套 handler：workspace 表为空（会话管理器还没有该工作区的
    // rootPath——fail-closed，不给默认根）。
    const unmapped = new Map<string, Handler>()
    registerBrainLibraryHandlers({
      handle(channel: string, handler: Handler) {
        unmapped.set(channel, handler)
      },
      push() {},
      async invokeClient() {
        return null
      },
    } as unknown as RpcServer, {
      windowManager: { getWorkspaceForWindow: () => WORKSPACE_ID },
      sessionManager: { getWorkspaces: () => [] },
    })
    const id = deposit('project', '无映射条目') // 数据在盘上，但根映射不到
    await expect(unmapped.get(RPC_CHANNELS.brainLibrary.LIST)!(context, { projectId: PROJECT_ID }))
      .rejects.toMatchObject({ code: 'BRAIN_LIBRARY_SCOPE_REQUIRED' })
    await expect(unmapped.get(RPC_CHANNELS.brainLibrary.DELETE)!(context, { layer: 'project', id, projectId: PROJECT_ID }))
      .rejects.toMatchObject({ code: 'BRAIN_LIBRARY_SCOPE_REQUIRED' })
    expect(brainWrites()).toEqual([])
  })

  it('登出的本地账号窗口：list 只回内置（project null，personal 空）', async () => {
    deposit('personal', '登出前条目')
    setTrustedProductSpaceAccountProvider(async () => null)
    setRuntimeActiveProductSpace(null)
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const result = (await list(context)) as {
      builtin: unknown[]
      personal: unknown[]
      project: unknown[] | null
    }
    expect(result.builtin.length).toBe(2)
    expect(result.personal).toEqual([])
    expect(result.project).toBeNull()
  })

  it('戳不符档删除 → DELETE_FAILED 且恰一条 delete_failed diag（F 审查 P2-4：换账号写侧备案）', async () => {
    // 预置一个戳不符档（文件形状合法、scope 戳的 accountId 是别人——换账
    // 号后同路径文件的第一种形态）：store 写侧锁内直读磁盘判 unusable 抛
    // 错，受控包装落 diag 后映射 DELETE_FAILED（读侧当不存在，list 为空）。
    const filePath = personalLibraryFilePath(PERSONAL_SCOPE)
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
    writeFileSync(filePath, JSON.stringify({
      v: 1,
      layer: 'personal',
      scope: { ...PERSONAL_SCOPE, accountId: 'account-other' },
      revision: 1,
      updatedAt: 1,
      agents: [],
      dismissed: [],
    }))
    const list = handlers.get(RPC_CHANNELS.brainLibrary.LIST)!
    const del = handlers.get(RPC_CHANNELS.brainLibrary.DELETE)!
    const before = (await list(context)) as { personal: Array<{ id: string }> }
    expect(before.personal).toEqual([]) // 读侧三态折叠：戳不符当不存在
    await expect(del(context, { layer: 'personal', id: 'dep_x' }))
      .rejects.toMatchObject({ code: 'BRAIN_LIBRARY_DELETE_FAILED' })
    const failures = brainWrites().filter(record => record.outcome === 'delete_failed')
    expect(failures).toHaveLength(1) // 恰一条，且不重复
    expect(String(failures[0]!.errorSummary)).not.toContain(tempConfigDir) // 摘要脱路径
  })

  afterAll(() => {
    disableDiagLog()
    if (originalConfigDir === undefined) {
      delete process.env.POLO_AI_CONFIG_DIR
    } else {
      process.env.POLO_AI_CONFIG_DIR = originalConfigDir
    }
    rmSync(tempConfigDir, { recursive: true, force: true })
    rmSync(tempWorkspaceRoot, { recursive: true, force: true })
  })
})
