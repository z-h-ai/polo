import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { SubAgentDraftIssue } from '@polo-ai/shared/agent/delegate/library/normalize'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'

// Isolate the config store BEFORE anything in this file's import graph can
// resolve CONFIG_DIR (fresh throwaway dir per run): the
// device-level user-sub-agents.json must land in a throwaway
// POLO_AI_CONFIG_DIR, not in the developer's real ~/.polo-ai. Everything that
// resolves CONFIG_DIR at call time is imported dynamically below.
const originalConfigDir = process.env.POLO_AI_CONFIG_DIR
const tempConfigDir = mkdtempSync(join(tmpdir(), 'sub-agents-rpc-config-'))
process.env.POLO_AI_CONFIG_DIR = tempConfigDir

type Handler = (
  context: { clientId: string; webContentsId: number | null; signal: AbortSignal },
  ...args: unknown[]
) => unknown

// SA-C5A-09：登出窗口＝webContentsId null（设备级文件与登录态无关，handler
// 不做 scope 推导——registerSubAgentsHandlers 连 deps 都不收，结构上没有
// deriveTrustedScopeTriple / 空间受限栅的调用面）。
const context = {
  clientId: 'renderer',
  webContentsId: null as number | null,
  signal: new AbortController().signal,
}

const { registerSubAgentsHandlers } = await import('../sub-agents')
const { getUserSubAgentsStorePath, resetUserSubAgentStoreForTests } = await import('@polo-ai/shared/agent/delegate/library/user-store')
const {
  getOfficialSubAgentsCachePath,
  resetOfficialSubAgentsCacheForTests,
  writeOfficialSubAgentsCache,
} = await import('@polo-ai/shared/admin/official-sub-agents-cache')
const { setRuntimeOfflineReadOnly } = await import('@polo-ai/server-core/runtime/product-space-executions')

const handlers = new Map<string, Handler>()

/** 一份可保存的最小草稿（其余字段全部合法，单字段定制做场景）。 */
function validDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: '自建条目甲',
    description: '一句话说明',
    tier: 'runner',
    tools: { mode: 'custom', names: ['read', 'grep'] },
    brief: '做法说明文本',
    enabled: true,
    expectedRevision: 0,
    ...overrides,
  }
}

/** 手写一条能过读侧解析的自建行（fixture——写侧会拦的同名遮蔽场景从文件侧造）。 */
function goodRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'usr_1111111111',
    name: '盘上好条目',
    description: '一句话说明',
    tier: 'runner',
    tools: { mode: 'custom', names: ['read'] },
    brief: 'b',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function writeStoreFile(content: string | object): void {
  mkdirSync(tempConfigDir, { recursive: true, mode: 0o700 })
  writeFileSync(getUserSubAgentsStorePath(), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
}

async function call(channel: string, input?: unknown): Promise<unknown> {
  return handlers.get(channel)!(context, input)
}

async function expectCoded(channel: string, input: unknown, code: string): Promise<void> {
  await expect(call(channel, input)).rejects.toMatchObject({ code })
}

describe('sub-agents settings RPC (POO-612 C5a, logged-out window)', () => {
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
    registerSubAgentsHandlers(server)
    // 每用例回「无文件、官方清单未配置」的起点（进程内快照与官方缓存都清）。
    resetUserSubAgentStoreForTests()
    resetOfficialSubAgentsCacheForTests()
    try {
      rmSync(getUserSubAgentsStorePath(), { force: true })
    } catch {}
    try {
      rmSync(getOfficialSubAgentsCachePath(), { force: true })
    } catch {}
    setRuntimeOfflineReadOnly(false)
  })

  // SA-C5A-02/04 的注册面断言在协议测试与 registration.test.ts；这里只钉
  // handler 行为（SA-C5A-05…10）。

  it('list 出参形状：official=内置两条兜底（enabled 恒 true、shadowed 恒 false），user 空、revision 0、storeState ok', async () => {
    const result = (await call(RPC_CHANNELS.subAgents.LIST)) as {
      official: Array<Record<string, unknown>>
      user: unknown[]
      revision: number
      storeState: string
    }
    expect(result.official.length).toBe(2)
    for (const entry of result.official) {
      expect([...Object.keys(entry)].sort()).toEqual([
        'brief', 'createdAt', 'description', 'enabled', 'id', 'name', 'shadowed', 'source', 'tier', 'tools',
      ])
      expect(entry.enabled).toBe(true)
      expect(entry.shadowed).toBe(false)
    }
    expect(result.official.map(entry => String(entry.source))).toEqual(['builtin', 'builtin'])
    expect(result.user).toEqual([])
    expect(result.revision).toBe(0)
    expect(result.storeState).toBe('ok')
  })

  it('下发官方清单生效：official 段切到下发条目（enabled true、shadowed false、下发顺序）', async () => {
    writeOfficialSubAgentsCache([
      { id: 'ag-isoaaaaaaaa', name: '定方案', description: 'd', tier: 'gatekeeper', tools: { mode: 'custom', names: ['read'] }, brief: 'b' },
    ])
    const result = (await call(RPC_CHANNELS.subAgents.LIST)) as { official: Array<{ id: string; name: string; enabled: boolean; shadowed: boolean }> }
    expect(result.official.map(entry => entry.id)).toEqual(['ag-isoaaaaaaaa'])
    expect(result.official[0]!.enabled).toBe(true)
    expect(result.official[0]!.shadowed).toBe(false)
  })

  it('SA-C5A-05：建一条 ok:true 且 revision=1；出参 agent 是线上摘要（usr_ 前缀、tools 显式清单）', async () => {
    const outcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft())) as {
      ok: boolean
      agent: Record<string, unknown>
      revision: number
    }
    expect(outcome.ok).toBe(true)
    expect(outcome.revision).toBe(1)
    expect([...Object.keys(outcome.agent)].sort()).toEqual([
      'brief', 'createdAt', 'description', 'enabled', 'id', 'name', 'shadowed', 'source', 'tier', 'tools',
    ])
    expect(String(outcome.agent.id)).toMatch(/^usr_[0-9a-f]{10}$/)
    expect(outcome.agent.source).toBe('user')
    expect(outcome.agent.enabled).toBe(true)
    expect(outcome.agent.shadowed).toBe(false)
    expect(outcome.agent.tools).toEqual({ mode: 'custom', names: ['read', 'grep'] })
    // list 活读即时可见，revision 同步。
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { user: Array<{ id: string; name: string }>; revision: number; storeState: string }
    expect(list.user.map(entry => entry.id)).toEqual([String(outcome.agent.id)])
    expect(list.revision).toBe(1)
    expect(list.storeState).toBe('ok')
  })

  it('SA-C5A-05：重复建同名 ok:false issues=[{field:name,reason:duplicate_name}]，revision 原值带回', async () => {
    const first = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft())) as { ok: boolean; revision: number }
    expect(first.ok).toBe(true)
    const second = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({ expectedRevision: 1 }))) as {
      ok: boolean
      issues: Array<{ field: string; reason: string }>
      revision: number
    }
    expect(second.ok).toBe(false)
    expect(second.issues).toEqual([{ field: 'name', reason: 'duplicate_name' }])
    expect(second.revision).toBe(1)
  })

  it('SA-C5A-05：取官方名（兜底两条的「探查」）→ reserved_name', async () => {
    const outcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({ name: '探查' }))) as {
      ok: boolean
      issues: Array<{ field: string; reason: string }>
    }
    expect(outcome.ok).toBe(false)
    expect(outcome.issues).toEqual([{ field: 'name', reason: 'reserved_name' }])
  })

  it('下发官方名同样保留：撞下发条目名 → reserved_name（官方清单未回落）', async () => {
    writeOfficialSubAgentsCache([
      { id: 'ag-isocccccccc', name: '定方案', description: 'd', tier: 'gatekeeper', tools: { mode: 'all' }, brief: 'b' },
    ])
    const outcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({ name: '定方案' }))) as {
      ok: boolean
      issues: Array<{ field: string; reason: string }>
    }
    expect(outcome.ok).toBe(false)
    expect(outcome.issues).toEqual([{ field: 'name', reason: 'reserved_name' }])
  })

  // SA-C5A-10 相关：13 词闭合词表的 RPC 可达面逐词钉一例。description_too_long
  // 是防御分支——cleanSubAgentDescription 第 ④⑤ 步按码点截到 120 并去尾空白，
  // 过了清洗的值长度不可能超 120，所以经本 RPC 不可达（normalize.ts 同款注释
  // ：「正常路径不可达，保留在词表里供跳过清洗的调用方兜底」）；其余 12 词
  // 各一例。
  describe('issues 闭合词表（13 词中经 RPC 可达的 12 词逐词一例）', () => {
    async function issuesFor(draft: Record<string, unknown>): Promise<Array<{ field: string; reason: string }>> {
      const outcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft(draft))) as {
        ok: boolean
        issues: Array<{ field: string; reason: string }>
      }
      expect(outcome.ok).toBe(false)
      return outcome.issues
    }

    it('name_required / name_too_long / name_unpublishable', async () => {
      expect(await issuesFor({ name: '   ' })).toEqual([{ field: 'name', reason: 'name_required' }])
      expect(await issuesFor({ name: '甲'.repeat(61) })).toEqual([{ field: 'name', reason: 'name_too_long' }])
      expect(await issuesFor({ name: '名字<切>' })).toEqual([{ field: 'name', reason: 'name_unpublishable' }])
    })

    it('description_required / description_forbidden_chars', async () => {
      expect(await issuesFor({ description: '   ' })).toEqual([{ field: 'description', reason: 'description_required' }])
      expect(await issuesFor({ description: '含<尖>括号' })).toEqual([{ field: 'description', reason: 'description_forbidden_chars' }])
    })

    it('brief_required / brief_too_long', async () => {
      expect(await issuesFor({ brief: '   ' })).toEqual([{ field: 'brief', reason: 'brief_required' }])
      expect(await issuesFor({ brief: '长'.repeat(8001) })).toEqual([{ field: 'brief', reason: 'brief_too_long' }])
    })

    it('tools_empty（空清单） / tools_unknown（重复名） / tier_unknown（非法档位）', async () => {
      expect(await issuesFor({ tools: { mode: 'custom', names: [] } })).toEqual([{ field: 'tools', reason: 'tools_empty' }])
      expect(await issuesFor({ tools: { mode: 'custom', names: ['read', 'read'] } })).toEqual([{ field: 'tools', reason: 'tools_unknown' }])
      expect(await issuesFor({ tier: 'ultra' })).toEqual([{ field: 'tier', reason: 'tier_unknown' }])
    })

    it('reserved_name / duplicate_name（同字段独立判定不互相掩盖）', async () => {
      await call(RPC_CHANNELS.subAgents.SAVE, validDraft())
      const outcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({ name: '探查', expectedRevision: 1 }))) as {
        ok: boolean
        issues: Array<{ field: string; reason: string }>
      }
      expect(outcome.ok).toBe(false)
      expect(outcome.issues).toContainEqual({ field: 'name', reason: 'reserved_name' })
      // 「探查」未落盘，所以只有 reserved_name 一条——重名另钉（上方用例）。
      expect(outcome.issues).not.toContainEqual({ field: 'name', reason: 'duplicate_name' })
    })
  })

  it('SA-C5A-06：错的 expectedRevision 抛 REVISION_CONFLICT；删不存在 id 抛 NOT_FOUND', async () => {
    await call(RPC_CHANNELS.subAgents.SAVE, validDraft())
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ name: '另一个名字', expectedRevision: 99 }), 'SUB_AGENTS_REVISION_CONFLICT')
    await expectCoded(RPC_CHANNELS.subAgents.DELETE, { id: 'usr_9999999999', expectedRevision: 1 }, 'SUB_AGENTS_NOT_FOUND')
    // 首写（无文件）要求 revision 0——非 0 同码。
    resetUserSubAgentStoreForTests()
    rmSync(getUserSubAgentsStorePath(), { force: true })
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ expectedRevision: 3 }), 'SUB_AGENTS_REVISION_CONFLICT')
  })

  it('SA-C5A-06：载荷形状不合法抛 INVALID_REQUEST（字段缺省/类型不符/tools 形状/revision 非整数）', async () => {
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, null, 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, 'nope', 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ name: 42 }), 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ enabled: 'yes' }), 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ tools: 'all' }), 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ tools: { mode: 'custom' } }), 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ tools: { mode: 'everything' } }), 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ expectedRevision: -1 }), 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ expectedRevision: 1.5 }), 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SET_ENABLED, { enabled: true, expectedRevision: 0 }, 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.SET_ENABLED, { id: 'usr_x', expectedRevision: 0 }, 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.DELETE, { expectedRevision: 0 }, 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.DELETE, { id: 'usr_x', expectedRevision: 'zero' }, 'SUB_AGENTS_INVALID_REQUEST')
    await expectCoded(RPC_CHANNELS.subAgents.LIST, 42, 'SUB_AGENTS_INVALID_REQUEST')
    // 磁盘无写入（全是参数层拒绝）。
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { revision: number }
    expect(list.revision).toBe(0)
  })

  it('set-enabled：ok:true 且 enabled 落盘；改写既有条目（save 带 id）保留 id 与 createdAt', async () => {
    const created = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft())) as { ok: boolean; agent: { id: string; createdAt: number }; revision: number }
    const disabled = (await call(RPC_CHANNELS.subAgents.SET_ENABLED, {
      id: created.agent.id,
      enabled: false,
      expectedRevision: created.revision,
    })) as { ok: boolean; agent: { enabled: boolean; id: string }; revision: number }
    expect(disabled.ok).toBe(true)
    expect(disabled.agent.enabled).toBe(false)
    expect(disabled.agent.id).toBe(created.agent.id)
    expect(disabled.revision).toBe(created.revision + 1)
    const edited = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({
      id: created.agent.id,
      name: '改名后的条目',
      expectedRevision: disabled.revision,
    }))) as { ok: boolean; agent: { id: string; name: string; createdAt: number }; revision: number }
    expect(edited.ok).toBe(true)
    expect(edited.agent.id).toBe(created.agent.id)
    expect(edited.agent.name).toBe('改名后的条目')
    expect(edited.agent.createdAt).toBe(created.agent.createdAt)
    // 改自己名字不报 duplicate_name（takenNames 排除自身）。
    const renamed = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({
      id: created.agent.id,
      name: '再改一次',
      expectedRevision: edited.revision,
    }))) as { ok: boolean }
    expect(renamed.ok).toBe(true)
  })

  it('delete：{revision} 出参，硬删后 list 不再含该条目', async () => {
    const created = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft())) as { agent: { id: string }; revision: number }
    const deleted = (await call(RPC_CHANNELS.subAgents.DELETE, {
      id: created.agent.id,
      expectedRevision: created.revision,
    })) as { revision: number }
    expect(deleted).toEqual({ revision: created.revision + 1 })
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { user: unknown[]; revision: number }
    expect(list.user).toEqual([])
    expect(list.revision).toBe(created.revision + 1)
  })

  it('SA-C5A-07：文件改坏（JSON 解析失败）→ list storeState corrupt、写抛 STORE_UNUSABLE、字节不变', async () => {
    writeStoreFile('{"v": 2, "kind": "user-sub-agents", "revision": 4, "updatedAt": 9, "agents": []},{bad json')
    const before = readFileSync(getUserSubAgentsStorePath())
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { storeState: string; user: unknown[]; revision: number }
    expect(list.storeState).toBe('corrupt')
    expect(list.user).toEqual([])
    expect(list.revision).toBe(0)
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft(), 'SUB_AGENTS_STORE_UNUSABLE')
    await expectCoded(RPC_CHANNELS.subAgents.DELETE, { id: 'usr_1111111111', expectedRevision: 4 }, 'SUB_AGENTS_STORE_UNUSABLE')
    expect(readFileSync(getUserSubAgentsStorePath()).equals(before)).toBe(true)
  })

  it('SA-C5A-07（C3 复查裁决语义）：文件含坏行 → list 报 ok 照常回好条目；写口抛 STORE_UNUSABLE 且字节不变', async () => {
    // 容器合法但 agents 里混一条解析不过的行（缺 updatedAt）：读侧宽容丢行，
    // 写侧拒写防静默删坏行（user-store R4）。
    writeStoreFile({
      v: 2,
      kind: 'user-sub-agents',
      revision: 2,
      updatedAt: 5,
      agents: [goodRow(), { id: 'usr_2222222222', name: '坏行条目', description: 'd', tier: 'runner', tools: { mode: 'custom', names: ['read'] }, brief: 'b', enabled: true, createdAt: 1 }],
    })
    const before = readFileSync(getUserSubAgentsStorePath())
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { storeState: string; user: Array<{ name: string }>; revision: number }
    expect(list.storeState).toBe('ok')
    expect(list.user.map(entry => entry.name)).toEqual(['盘上好条目'])
    expect(list.revision).toBe(2)
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ expectedRevision: 2 }), 'SUB_AGENTS_STORE_UNUSABLE')
    await expectCoded(RPC_CHANNELS.subAgents.SET_ENABLED, { id: 'usr_1111111111', enabled: false, expectedRevision: 2 }, 'SUB_AGENTS_STORE_UNUSABLE')
    expect(readFileSync(getUserSubAgentsStorePath()).equals(before)).toBe(true)
  })

  it('SA-C5A-07：写盘失败（目录只读）→ WRITE_FAILED；磁盘语义由 store 侧包装（锁内直读先过）', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      console.log('skip WRITE_FAILED case under root (permission gates do not bind)')
      return
    }
    const created = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft())) as { revision: number }
    // 锁目录（configDir/locks/…）先在首写时建成可写子目录；只把 configDir
    // 本身转只读——锁获取照常，原子写的临时文件创建失败 → write_failed。
    chmodSync(tempConfigDir, 0o555)
    try {
      await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ name: '写不进的名字', expectedRevision: created.revision }), 'SUB_AGENTS_WRITE_FAILED')
      const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { user: Array<{ name: string }> }
      expect(list.user.map(entry => entry.name)).toEqual(['自建条目甲'])
    } finally {
      chmodSync(tempConfigDir, 0o700)
    }
  })

  it('SA-C5A-08：离线只读时三个写通道抛 OFFLINE_READ_ONLY，list 照常（读侧不门控）', async () => {
    setRuntimeOfflineReadOnly(true)
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft(), 'SUB_AGENTS_OFFLINE_READ_ONLY')
    await expectCoded(RPC_CHANNELS.subAgents.SET_ENABLED, { id: 'usr_1111111111', enabled: false, expectedRevision: 0 }, 'SUB_AGENTS_OFFLINE_READ_ONLY')
    await expectCoded(RPC_CHANNELS.subAgents.DELETE, { id: 'usr_1111111111', expectedRevision: 0 }, 'SUB_AGENTS_OFFLINE_READ_ONLY')
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { storeState: string; official: unknown[] }
    expect(list.storeState).toBe('ok')
    expect(list.official.length).toBe(2)
    setRuntimeOfflineReadOnly(false)
    // 门开回归：同一草稿即可写入。
    const outcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft())) as { ok: boolean }
    expect(outcome.ok).toBe(true)
  })

  it('SA-C5A-09：登出窗口（webContentsId null）列表与增改停删全链路正常', async () => {
    expect(context.webContentsId).toBeNull()
    const created = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft())) as { ok: boolean; agent: { id: string }; revision: number }
    expect(created.ok).toBe(true)
    const toggled = (await call(RPC_CHANNELS.subAgents.SET_ENABLED, { id: created.agent.id, enabled: false, expectedRevision: created.revision })) as { ok: boolean }
    expect(toggled.ok).toBe(true)
    const edited = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({ id: created.agent.id, name: '登出改名', expectedRevision: created.revision + 1 }))) as { ok: boolean }
    expect(edited.ok).toBe(true)
    const deleted = (await call(RPC_CHANNELS.subAgents.DELETE, { id: created.agent.id, expectedRevision: created.revision + 2 })) as { revision: number }
    expect(deleted.revision).toBe(created.revision + 3)
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { user: unknown[] }
    expect(list.user).toEqual([])
  })

  it('SA-C5A-07：容器不合 schema（v≠2 / kind 不符）→ list storeState unusable、写抛 STORE_UNUSABLE、字节不变', async () => {
    // v≠2：容器形状合法但版本不属于本模块 schema。
    writeStoreFile({ v: 3, kind: 'user-sub-agents', revision: 1, updatedAt: 1, agents: [goodRow()] })
    let before = readFileSync(getUserSubAgentsStorePath())
    let list = (await call(RPC_CHANNELS.subAgents.LIST)) as { storeState: string; user: unknown[]; revision: number }
    expect(list.storeState).toBe('unusable')
    expect(list.user).toEqual([])
    expect(list.revision).toBe(0)
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft(), 'SUB_AGENTS_STORE_UNUSABLE')
    await expectCoded(RPC_CHANNELS.subAgents.DELETE, { id: 'usr_1111111111', expectedRevision: 1 }, 'SUB_AGENTS_STORE_UNUSABLE')
    expect(readFileSync(getUserSubAgentsStorePath()).equals(before)).toBe(true)
    // kind 不符：别的模块误占本路径。
    writeStoreFile({ v: 2, kind: 'some-other-module', revision: 1, updatedAt: 1, agents: [] })
    before = readFileSync(getUserSubAgentsStorePath())
    list = (await call(RPC_CHANNELS.subAgents.LIST)) as { storeState: string; user: unknown[]; revision: number }
    expect(list.storeState).toBe('unusable')
    expect(list.user).toEqual([])
    expect(list.revision).toBe(0)
    await expectCoded(RPC_CHANNELS.subAgents.SET_ENABLED, { id: 'usr_1111111111', enabled: false, expectedRevision: 1 }, 'SUB_AGENTS_STORE_UNUSABLE')
    expect(readFileSync(getUserSubAgentsStorePath()).equals(before)).toBe(true)
  })

  it('SUB_AGENTS_NOT_FOUND：save 带未知 id / set-enabled 未知 id；官方 id（ag-* / builtin:*）不可改删', async () => {
    await call(RPC_CHANNELS.subAgents.SAVE, validDraft())
    // save 带未知自建 id（改写形态——id 不在自建存储里）。name 用未占名：
    // 草稿尺先判（撞已建条目名会先回 issues），id 不可达在尺后抛 NOT_FOUND。
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ id: 'usr_0000000000', name: '另一个名字', expectedRevision: 1 }), 'SUB_AGENTS_NOT_FOUND')
    await expectCoded(RPC_CHANNELS.subAgents.SET_ENABLED, { id: 'usr_0000000000', enabled: false, expectedRevision: 1 }, 'SUB_AGENTS_NOT_FOUND')
    // 官方 id 不在自建命名空间（usr_ 之外），改与删都 NOT_FOUND。
    await expectCoded(RPC_CHANNELS.subAgents.SAVE, validDraft({ id: 'ag-isoaaaaaaaa', name: '另一个名字', expectedRevision: 1 }), 'SUB_AGENTS_NOT_FOUND')
    await expectCoded(RPC_CHANNELS.subAgents.DELETE, { id: 'builtin:scout', expectedRevision: 1 }, 'SUB_AGENTS_NOT_FOUND')
  })

  it('两 issue 并存：撞官方名的存量行在场，新行同名再撞 → reserved_name 与 duplicate_name 并存', async () => {
    // 存量行从文件侧造（写侧今日会以 reserved_name 拦——既有数据形态）：
    // 名字撞兜底官方名「探查」。
    writeStoreFile({
      v: 2,
      kind: 'user-sub-agents',
      revision: 1,
      updatedAt: 1,
      agents: [goodRow({ id: 'usr_5555555555', name: '探查' })],
    })
    const outcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({ name: '探查', expectedRevision: 1 }))) as {
      ok: boolean
      issues: Array<{ field: string; reason: string }>
    }
    expect(outcome.ok).toBe(false)
    // 两个显式判据独立命中不互相掩盖（reserved 在前——草稿尺判定序）。
    expect(outcome.issues).toEqual([
      { field: 'name', reason: 'reserved_name' },
      { field: 'name', reason: 'duplicate_name' },
    ])
  })

  it('C5a 审查 R4：tools 落 store 前归一——custom 按规范序排（save 响应与 list 读回一致）、all 剥掉多带的 names、重复名不去重', async () => {
    // custom：盘上乱序进来，save 响应与 list 读回都是规范序（read 在 grep 前）。
    const outcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({ tools: { mode: 'custom', names: ['grep', 'read'] } }))) as {
      ok: boolean
      agent: { tools: { mode: string; names: string[] } }
      revision: number
    }
    expect(outcome.ok).toBe(true)
    expect(outcome.agent.tools).toEqual({ mode: 'custom', names: ['read', 'grep'] })
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { user: Array<{ tools: { mode: string; names: string[] } }>; revision: number }
    expect(list.user[0]!.tools).toEqual({ mode: 'custom', names: ['read', 'grep'] })
    // all：线上多带的 names 键在归一时剥掉——落盘行只有 mode 键。
    const allOutcome = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({
      name: '全量工具条目',
      tools: { mode: 'all', names: ['garbage'] },
      expectedRevision: list.revision,
    }))) as { ok: boolean }
    expect(allOutcome.ok).toBe(true)
    const raw = JSON.parse(readFileSync(getUserSubAgentsStorePath(), 'utf8')) as { agents: Array<Record<string, unknown>> }
    const allRow = raw.agents.find(row => row.name === '全量工具条目')!
    expect(Object.keys(allRow.tools as Record<string, unknown>)).toEqual(['mode'])
    // 重复名不去重：store 往返尺仍报 tools_unknown（词表语义保持现状）。
    const duplicate = (await call(RPC_CHANNELS.subAgents.SAVE, validDraft({
      name: '重复名条目',
      tools: { mode: 'custom', names: ['read', 'read'] },
      expectedRevision: list.revision + 1,
    }))) as { ok: boolean; issues: SubAgentDraftIssue[] }
    expect(duplicate.ok).toBe(false)
    expect(duplicate.issues).toEqual([{ field: 'tools', reason: 'tools_unknown' }])
  })

  it('词表类型钉：issues reason 闭合词表被「RPC 可达 12 词＋防御分支 description_too_long」全覆盖', () => {
    // 上方逐词用例覆盖的 12 词（13 词中经 RPC 可达的全集）。
    type RpcCoveredIssueReason =
      | 'name_required' | 'name_too_long' | 'name_unpublishable'
      | 'description_required' | 'description_forbidden_chars'
      | 'brief_required' | 'brief_too_long'
      | 'tools_empty' | 'tools_unknown' | 'tier_unknown'
      | 'reserved_name' | 'duplicate_name'
    // channel-map-parity 同款编译期钉：词表扩员而用例没跟上时 Exclude 非
    // never，AssertNever 在编译期报错（description_too_long 是不可达防御
    // 分支，单列豁免）。
    type AssertNever<T extends never> = true
    const _issueReasonTablePinned: AssertNever<
      Exclude<SubAgentDraftIssue['reason'], RpcCoveredIssueReason | 'description_too_long'>
    > = true
    void _issueReasonTablePinned
    expect(_issueReasonTablePinned).toBe(true)
  })

  it('同名遮蔽：盘上存量自建名撞下发官方名 → user 条目 shadowed:true，official 恒 false', async () => {
    writeOfficialSubAgentsCache([
      { id: 'ag-isodddddddd', name: '定方案', description: 'd', tier: 'gatekeeper', tools: { mode: 'all' }, brief: 'b' },
    ])
    // 存量数据从文件侧造（写侧 today 会以 reserved_name 拦——这正是「运营
    // 以后新增的官方名撞上用户已有条目」的既有数据形态）。
    writeStoreFile({
      v: 2,
      kind: 'user-sub-agents',
      revision: 1,
      updatedAt: 1,
      agents: [
        goodRow({ id: 'usr_3333333333', name: '定方案' }),
        goodRow({ id: 'usr_4444444444', name: '不撞名的条目' }),
      ],
    })
    const list = (await call(RPC_CHANNELS.subAgents.LIST)) as { user: Array<{ name: string; shadowed: boolean }>; official: Array<{ shadowed: boolean }> }
    const shadowed = Object.fromEntries(list.user.map(entry => [entry.name, entry.shadowed]))
    expect(shadowed['定方案']).toBe(true)
    expect(shadowed['不撞名的条目']).toBe(false)
    for (const entry of list.official) {
      expect(entry.shadowed).toBe(false)
    }
  })

  afterAll(() => {
    resetOfficialSubAgentsCacheForTests()
    resetUserSubAgentStoreForTests()
    setRuntimeOfflineReadOnly(false)
    if (originalConfigDir === undefined) {
      delete process.env.POLO_AI_CONFIG_DIR
    } else {
      process.env.POLO_AI_CONFIG_DIR = originalConfigDir
    }
    rmSync(tempConfigDir, { recursive: true, force: true })
  })
})
