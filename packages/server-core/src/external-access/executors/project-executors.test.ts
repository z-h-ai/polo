import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { AdminError } from '@polo-ai/shared/admin'
import {
  updateProductSpaceContextStorage,
} from '@polo-ai/shared/config'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { PushTarget } from '@polo-ai/shared/protocol'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import { PRODUCT_SPACE_CONTRACT_VERSION } from '@polo-ai/shared/product-spaces'
import type {
  ListOrganizationColleaguesResponse,
  ListPersonalProjectsResponse,
  ListProjectMembersResponse,
  ListProjectsResponse,
  ListProjectsResponseR5,
  PersonalProjectMutationResponse,
  PersonalProjectSummary,
  ProjectMember,
  ProjectMutationResponse,
  ProjectSummary,
  RemoveProjectMemberResponse,
  UpdateProjectMemberResponse,
} from '@polo-ai/shared/protocol'
import {
  PROJECT_CONTRACT_VERSION,
  PROJECT_CONTRACT_VERSION_R2,
  PROJECT_CONTRACT_VERSION_R5,
} from '@polo-ai/shared/protocol'
import type { CapabilityExecutorContext } from '../types'
import { buildProjectCapabilityExecutors } from './project'
import { registerServerCoreCapabilityExecutors } from './index'
import { registeredCapabilityExecutorIds, unregisterCapabilityExecutor } from '../capability-registry'
import {
  resetProjectMembersActiveProductSpaceReaderForTests,
  resetProjectMembersAdminForTests,
  setProjectMembersActiveProductSpaceReaderForTests,
  setProjectMembersAdminForTests,
} from '../../project-members/service'
import type { ProjectMembersAdmin } from '../../project-members/admin-client'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'

/**
 * POO-671 C4 — 域A 项目执行器定向单测（AC-C4-1..6/8/10..14 的单元层自证）。
 *
 * 服务交互全部走 setProjectMembersAdminForTests 内存夹具（对照
 * project-members/__tests__/personal-scope.test.ts 的 admin mock 样式）；
 * 企业分支的 organizationEnterpriseId 组装走真实
 * updateProductSpaceContextStorage 夹具（bun test preload 已隔离
 * POLO_AI_CONFIG_DIR）；推送用捕帧假 RpcServer 断言补丁 32 载荷。
 */

const ACCOUNT_ID = 'account-c4'
const EVIL_ACCOUNT_ID = 'account-evil'
const SPACE_ID = 'space-c4'
const PERSONAL_SPACE_ID = 'space-c4-personal'
const ORG_ID = 'ent-c4'
const PROJECT_ID = 'proj-c4-1'
const WORKSPACE_ID = 'ws-c4'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: ORG_ID,
  name: '华东区组织',
  role: 'owner',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: ORG_ID },
} as unknown as TrustedProductSpaceSummary

const PERSONAL_SPACE = {
  id: PERSONAL_SPACE_ID,
  kind: 'personal',
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account' },
} as unknown as TrustedProductSpaceSummary

const ORG_SCOPE = { accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, organizationEnterpriseId: ORG_ID }
const PERSONAL_SCOPE = { accountId: ACCOUNT_ID, productSpaceId: PERSONAL_SPACE_ID }

/** 企业 r1 摘要（保持 r1 形状：归一后无 archivedAt/fileEditPolicy 键）。 */
const ENTERPRISE_PROJECT_ROW: ProjectSummary = {
  id: PROJECT_ID,
  organizationEnterpriseId: ORG_ID,
  organizationProductSpaceId: SPACE_ID,
  name: '季度OKR整理',
  purpose: '对齐',
  createdByAccountId: ACCOUNT_ID,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
  myRole: 'owner',
  memberCount: 3,
}

const PERSONAL_PROJECT_ROW: PersonalProjectSummary = {
  id: PROJECT_ID,
  name: '我的求职准备',
  purpose: '秋招材料集中管理',
  createdByAccountId: ACCOUNT_ID,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
  myRole: 'owner',
  memberCount: 1,
}

const ENTERPRISE_LIST: ListProjectsResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  organizationEnterpriseId: ORG_ID,
  projects: [ENTERPRISE_PROJECT_ROW],
}

/** r5 应答：r5 感知后台一次答齐（服务层不再二次读 'r4'）。 */
const ENTERPRISE_LIST_R5: ListProjectsResponseR5 = {
  contractVersion: PROJECT_CONTRACT_VERSION_R5,
  organizationEnterpriseId: ORG_ID,
  projects: [{ ...ENTERPRISE_PROJECT_ROW, fileEditPolicy: 'everyone', archivedAt: null, members: [] }],
}

const PERSONAL_LIST: ListPersonalProjectsResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION_R2,
  productSpaceId: PERSONAL_SPACE_ID,
  projects: [PERSONAL_PROJECT_ROW],
}

const ENTERPRISE_MUTATION: ProjectMutationResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  project: ENTERPRISE_PROJECT_ROW,
}

const PERSONAL_MUTATION: PersonalProjectMutationResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION_R2,
  project: PERSONAL_PROJECT_ROW,
}

const MEMBER_ROW: ProjectMember = {
  accountId: 'user-1',
  displayName: '张三',
  role: 'member',
  createdAt: '2026-12-03T00:00:00.000Z',
  avatarUrl: null,
}

const MEMBERS_RESPONSE: ListProjectMembersResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  projectId: PROJECT_ID,
  members: [MEMBER_ROW],
}

const COLLEAGUES_RESPONSE: ListOrganizationColleaguesResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  organizationEnterpriseId: ORG_ID,
  colleagues: [
    { accountId: 'user-1', displayName: '张三', organizationRole: 'manager', avatarUrl: null },
    { accountId: 'user-2', displayName: '张伟', organizationRole: 'member', avatarUrl: null },
    { accountId: 'user-3', displayName: null, organizationRole: 'member', avatarUrl: null },
    { accountId: 'user-4', displayName: '李四', organizationRole: 'member', avatarUrl: null },
  ],
}

/** 每个用例自己装配 admin；缺省全方法炸（漏配即红）。 */
function unusedAdmin(): ProjectMembersAdmin {
  const boom = () => {
    throw new Error('not used in this test')
  }
  return {
    listProjects: boom,
    listArchivedProjects: boom,
    archiveProject: boom,
    restoreProject: boom,
    listArchivedPersonalProjects: boom,
    archivePersonalProject: boom,
    restorePersonalProject: boom,
    createProject: boom,
    updateProject: boom,
    listProjectMembers: boom,
    addProjectMembers: boom,
    updateProjectMember: boom,
    removeProjectMember: boom,
    listOrganizationColleagues: boom,
    listProductSpacesR3: boom,
    listPersonalProjects: boom,
    createPersonalProject: boom,
    getPersonalProject: boom,
    updatePersonalProject: boom,
  }
}

/** 捕帧假 RpcServer：只喂 push。 */
function fakeServer(): RpcServer & { pushed: Array<{ channel: string; target: unknown; args: unknown[] }> } {
  const pushed: Array<{ channel: string; target: unknown; args: unknown[] }> = []
  return {
    pushed,
    handle: () => {},
    push: (channel: string, target: PushTarget, ...args: unknown[]) => {
      pushed.push({ channel, target, args })
    },
    invokeClient: async () => null,
    hasClientCapability: () => false,
    findClientsWithCapability: () => [],
  } as unknown as RpcServer & { pushed: Array<{ channel: string; target: unknown; args: unknown[] }> }
}

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID }] },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

function execCtx(overrides: Partial<CapabilityExecutorContext['scope']> & { source?: 'chat' | 'cli-direct' | 'cli-turn' } = {}): CapabilityExecutorContext {
  const scope = { accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, workspaceId: WORKSPACE_ID, ...overrides }
  return {
    scope,
    projectId: null,
    ...(overrides.source !== undefined ? { source: overrides.source } : {}),
  }
}

function commitEnterpriseFence(): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectMembersActiveProductSpaceReaderForTests((id, productSpaceId) =>
    id === ACCOUNT_ID && productSpaceId === SPACE_ID ? ENTERPRISE_SPACE : null)
  // 企业分支的 organizationEnterpriseId 组装走真实 preferences 夹具
  // （preload 已把 POLO_AI_CONFIG_DIR 指进一次性目录）。
  updateProductSpaceContextStorage(ACCOUNT_ID, {
    verifiedContext: {
      list: {
        contractVersion: PRODUCT_SPACE_CONTRACT_VERSION,
        personalProductSpaceId: PERSONAL_SPACE_ID as never,
        productSpaces: [
          {
            id: PERSONAL_SPACE_ID as never,
            kind: 'personal',
            name: '我的空间',
            accessMode: 'active' as const,
            payer: { kind: 'account' as const },
          },
          {
            id: SPACE_ID as never,
            kind: 'enterprise' as const,
            enterpriseId: ORG_ID as never,
            name: '华东区组织',
            role: 'owner' as const,
            accessMode: 'active' as const,
            payer: { kind: 'enterprise' as const, enterpriseId: ORG_ID as never },
          },
        ],
      },
      activeProductSpaceId: SPACE_ID,
      verifiedAt: Date.now(),
    },
  })
}

function commitPersonalFence(): void {
  setRuntimeActiveProductSpace(PERSONAL_SPACE_ID, 'personal')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectMembersActiveProductSpaceReaderForTests((id, productSpaceId) =>
    id === ACCOUNT_ID && productSpaceId === PERSONAL_SPACE_ID ? PERSONAL_SPACE : null)
}

const deps = makeDeps()
const server = fakeServer()
const executors = buildProjectCapabilityExecutors(deps, server)
const call = (id: string, args: unknown, ctx: CapabilityExecutorContext) =>
  executors.get(id)!(args, ctx) as Promise<{ ok: boolean; error?: string; message: string; data?: unknown }>

function memberPushes(): Array<Record<string, unknown>> {
  return server.pushed
    .filter(entry => entry.channel === 'projectMembers:changed')
    .map(entry => entry.args[0] as Record<string, unknown>)
}

beforeEach(() => {
  server.pushed.length = 0
  commitEnterpriseFence()
})

afterEach(() => {
  resetProjectMembersAdminForTests()
  resetProjectMembersActiveProductSpaceReaderForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
  // 清掉本文件的 verifiedContext 夹具（配置目录本身已是一次性的）。
  updateProductSpaceContextStorage(ACCOUNT_ID, { verifiedContext: null })
  updateProductSpaceContextStorage(EVIL_ACCOUNT_ID, { verifiedContext: null })
})

describe('project executors — 生命周期（AC-C4-1/2/3）', () => {
  it('AC-C4-1: 个人与企业空间各建成一项目，归一 ProjectSummary 字段一致（个人行不带组织键）', async () => {
    const createCalls: Array<{ org?: string; command?: unknown; accountId?: string; space?: string }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      createProject: async (organizationEnterpriseId, command) => {
        createCalls.push({ org: organizationEnterpriseId, command })
        return ENTERPRISE_MUTATION
      },
      createPersonalProject: async (accountId, productSpaceId, command) => {
        createCalls.push({ accountId, space: productSpaceId, command })
        return PERSONAL_MUTATION
      },
      listProjects: async () => ENTERPRISE_LIST,
      listPersonalProjects: async () => PERSONAL_LIST,
    })
    commitEnterpriseFence()
    const enterprise = await call('project.create', { name: '季度OKR整理', purpose: '对齐' }, execCtx())
    expect(enterprise.ok).toBe(true)
    commitPersonalFence()
    const personal = await call('project.create', { name: '我的求职准备', purpose: '秋招材料集中管理' }, execCtx({ productSpaceId: PERSONAL_SPACE_ID }))
    expect(personal.ok).toBe(true)
    expect(createCalls).toEqual([
      { org: ORG_ID, command: { name: '季度OKR整理', purpose: '对齐' } },
      { accountId: ACCOUNT_ID, space: PERSONAL_SPACE_ID, command: { name: '我的求职准备', purpose: '秋招材料集中管理' } },
    ])

    // 两行归一后的键集一致；个人行不带也不伪造组织字段。
    const enterpriseProject = (enterprise.data as { project: Record<string, unknown> }).project
    const personalProject = (personal.data as { project: Record<string, unknown> }).project
    expect(Object.keys(enterpriseProject).sort()).toEqual(Object.keys(personalProject).sort())
    expect(Object.keys(enterpriseProject).sort()).toEqual([
      'createdAt', 'createdByAccountId', 'id', 'memberCount', 'myRole', 'name', 'purpose', 'updatedAt',
    ])
    expect(personalProject).toMatchObject({ id: PROJECT_ID, myRole: 'owner', memberCount: 1 })
    expect(JSON.stringify(personalProject)).not.toContain('organizationEnterpriseId')

    // 两个空间的 list 都归一同形。
    commitEnterpriseFence()
    const enterpriseList = await call('project.list', {}, execCtx())
    commitPersonalFence()
    const personalList = await call('project.list', {}, execCtx({ productSpaceId: PERSONAL_SPACE_ID }))
    expect(enterpriseList.ok).toBe(true)
    expect(personalList.ok).toBe(true)
    const enterpriseRow = (enterpriseList.data as { projects: Array<Record<string, unknown>> }).projects[0]!
    const personalRow = (personalList.data as { projects: Array<Record<string, unknown>> }).projects[0]!
    expect(Object.keys(enterpriseRow).sort()).toEqual(Object.keys(personalRow).sort())
  })

  it('AC-C4-2: 重名 create 返回 prj_name_conflict 且无副作用（不推送、admin 只调一次）', async () => {
    let createCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      createProject: async () => {
        createCalls += 1
        throw new AdminError('Name conflict', 'prj_name_conflict', { status: 409 })
      },
    })

    const result = await call('project.create', { name: '重复名' }, execCtx())
    expect(result.ok).toBe(false)
    expect(result.error).toBe('prj_name_conflict')
    expect(createCalls).toBe(1)
    expect(memberPushes()).toHaveLength(0)
  })

  it('AC-C4-3: 归档后 includeArchived 可见归档行；恢复后回默认列表', async () => {
    const ARCHIVED_ROW: ProjectSummary = { ...ENTERPRISE_PROJECT_ROW, id: 'proj-archived' }
    let archiveCalls: string[] = []
    let restoreCalls: string[] = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      archiveProject: async (organizationEnterpriseId, projectId) => {
        archiveCalls.push(`${organizationEnterpriseId}/${projectId}`)
        return { contractVersion: PROJECT_CONTRACT_VERSION, project: { ...ARCHIVED_ROW, archivedAt: '2026-12-30T00:00:00.000Z' } }
      },
      restoreProject: async (organizationEnterpriseId, projectId) => {
        restoreCalls.push(`${organizationEnterpriseId}/${projectId}`)
        return { contractVersion: PROJECT_CONTRACT_VERSION, project: ARCHIVED_ROW }
      },
      listProjects: async () => ENTERPRISE_LIST,
      listArchivedProjects: async () => ({
        contractVersion: PROJECT_CONTRACT_VERSION,
        organizationEnterpriseId: ORG_ID,
        projects: [{ ...ARCHIVED_ROW, archivedAt: '2026-12-30T00:00:00.000Z' }],
      }),
    })

    const archived = await call('project.archive', { projectId: 'proj-archived' }, execCtx())
    expect(archived.ok).toBe(true)
    expect(archiveCalls).toEqual([`${ORG_ID}/proj-archived`])
    expect(memberPushes()).toHaveLength(1)
    expect(memberPushes()[0]).toMatchObject({ kind: 'project', reason: 'archive', projectIds: ['proj-archived'] })

    const listWithArchived = await call('project.list', { includeArchived: true }, execCtx())
    expect(listWithArchived.ok).toBe(true)
    const archivedRows = (listWithArchived.data as { archived: Array<Record<string, unknown>> }).archived
    expect(archivedRows).toHaveLength(1)
    expect(archivedRows[0]).toMatchObject({ id: 'proj-archived', archivedAt: '2026-12-30T00:00:00.000Z' })

    const restored = await call('project.restore', { projectId: 'proj-archived' }, execCtx())
    expect(restored.ok).toBe(true)
    expect(restoreCalls).toEqual([`${ORG_ID}/proj-archived`])
    const defaultList = await call('project.list', {}, execCtx())
    expect((defaultList.data as { projects: Array<{ id: string }> }).projects.map(row => row.id)).toContain(PROJECT_ID)
  })

  it('AC-C4-13: list 不带 includeArchived 时 archived 空数组且只调一次 pmListProjects；带时含归档行', async () => {
    let listCalls = 0
    let archivedListCalls = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async () => {
        listCalls += 1
        return ENTERPRISE_LIST_R5
      },
      listArchivedProjects: async () => {
        archivedListCalls += 1
        return { contractVersion: PROJECT_CONTRACT_VERSION, organizationEnterpriseId: ORG_ID, projects: [] }
      },
    })

    const plain = await call('project.list', {}, execCtx())
    expect(plain.ok).toBe(true)
    expect(listCalls).toBe(1)
    expect(archivedListCalls).toBe(0)
    expect((plain.data as { archived: unknown[] }).archived).toEqual([])

    await call('project.list', { includeArchived: true }, execCtx())
    expect(listCalls).toBe(2)
    expect(archivedListCalls).toBe(1)
  })
})

describe('project executors — 权限与成员（AC-C4-4/5/6）', () => {
  it('AC-C4-4: 非管理员改设置返回 prj_forbidden（admin 是角色权威），失败不推送', async () => {
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      updateProject: async () => {
        throw new AdminError('Forbidden', 'prj_forbidden', { status: 403 })
      },
    })
    const result = await call('project.update', { projectId: PROJECT_ID, name: '改名' }, execCtx())
    expect(result.ok).toBe(false)
    expect(result.error).toBe('prj_forbidden')
    expect(memberPushes()).toHaveLength(0)
  })

  it('AC-C4-5: 企业空间加成员后成员列表更新；最后一位 owner 的降级与移除被拒', async () => {
    let roster: ProjectMember[] = [{ ...MEMBER_ROW, role: 'owner' as const }]
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      addProjectMembers: async (_org, _projectId, command) => {
        roster = [
          ...roster,
          ...command.accountIds.map(accountId => ({
            accountId,
            displayName: `成员-${accountId}`,
            role: command.role,
            createdAt: '2026-12-30T00:00:00.000Z',
            avatarUrl: null,
          })),
        ]
        return { contractVersion: PROJECT_CONTRACT_VERSION, projectId: PROJECT_ID, members: roster }
      },
      listProjectMembers: async () => ({ contractVersion: PROJECT_CONTRACT_VERSION, projectId: PROJECT_ID, members: roster }),
      updateProjectMember: async () => {
        throw new AdminError('Last owner', 'prj_last_owner', { status: 409 })
      },
      removeProjectMember: async () => {
        throw new AdminError('Last owner', 'prj_last_owner', { status: 409 })
      },
    })

    const add = await call('project.memberAdd', { projectId: PROJECT_ID, accountIds: ['user-2', 'user-3'], role: 'member' }, execCtx())
    expect(add.ok).toBe(true)
    const members = (add.data as { members: Array<{ accountId: string }> }).members
    expect(members.map(member => member.accountId)).toEqual(['user-1', 'user-2', 'user-3'])

    const listed = await call('project.memberList', { projectId: PROJECT_ID }, execCtx())
    expect((listed.data as { members: unknown[] }).members).toHaveLength(3)

    const demote = await call('project.memberUpdateRole', { projectId: PROJECT_ID, targetAccountId: 'user-1', role: 'member' }, execCtx())
    expect(demote.ok).toBe(false)
    expect(demote.error).toBe('prj_last_owner')
    const remove = await call('project.memberRemove', { projectId: PROJECT_ID, targetAccountId: 'user-1' }, execCtx())
    expect(remove.ok).toBe(false)
    expect(remove.error).toBe('prj_last_owner')
    // 两次被拒的变更都没有推送。
    expect(memberPushes()).toHaveLength(1)
  })

  it('AC-C4-6: 个人空间成员工具返回 pm_unavailable_in_personal（服务层 kind 门，admin 零调用）', async () => {
    commitPersonalFence()
    const admin = unusedAdmin()
    let adminCalls = 0
    setProjectMembersAdminForTests(new Proxy(admin, {
      get: (target, key) => {
        const original = (target as unknown as Record<string, unknown>)[key as string]
        if (typeof original !== 'function') return original
        return (...callArgs: unknown[]) => {
          adminCalls += 1
          return (original as (...rest: unknown[]) => unknown)(...callArgs)
        }
      },
    }) as ProjectMembersAdmin)

    const personalCtx = execCtx({ productSpaceId: PERSONAL_SPACE_ID })
    const attempts: Array<() => Promise<unknown>> = [
      () => call('project.memberList', { projectId: PROJECT_ID }, personalCtx),
      () => call('project.memberAdd', { projectId: PROJECT_ID, accountIds: ['user-1'], role: 'member' }, personalCtx),
      () => call('project.memberUpdateRole', { projectId: PROJECT_ID, targetAccountId: 'user-1', role: 'member' }, personalCtx),
      () => call('project.memberRemove', { projectId: PROJECT_ID, targetAccountId: 'user-1' }, personalCtx),
      () => call('project.colleagueSearch', { projectId: PROJECT_ID }, personalCtx),
    ]
    for (const attempt of attempts) {
      const result = (await attempt()) as { ok: boolean; error?: string }
      expect(result.ok).toBe(false)
      expect(result.error).toBe('pm_unavailable_in_personal')
    }
    expect(adminCalls).toBe(0)
    expect(memberPushes()).toHaveLength(0)
  })
})

describe('project executors — scope 组装（AC-C4-10 与 fail closed）', () => {
  it('AC-C4-10: 企业分支组装的 organizationEnterpriseId 来自 verifiedContext 清单', async () => {
    const listCalls: string[] = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listProjects: async (organizationEnterpriseId) => {
        listCalls.push(organizationEnterpriseId)
        return ENTERPRISE_LIST_R5
      },
    })
    const result = await call('project.list', {}, execCtx())
    expect(result.ok).toBe(true)
    expect(listCalls).toEqual([ORG_ID])
  })

  it('AC-C4-10: 人为改 accountId 为非可信账号时服务层拒绝 pm_scope_changed', async () => {
    commitPersonalFence()
    setProjectMembersAdminForTests(unusedAdmin())
    const result = await call('project.list', {}, execCtx({ productSpaceId: PERSONAL_SPACE_ID, accountId: EVIL_ACCOUNT_ID }))
    expect(result.ok).toBe(false)
    expect(result.error).toBe('pm_scope_changed')
  })

  it('企业分支解析不出 organizationEnterpriseId（无 verified 快照）→ EXT_ACCESS_SCOPE_REQUIRED，不调服务层', async () => {
    let adminCalls = 0
    setProjectMembersAdminForTests(new Proxy(unusedAdmin(), {
      get: (target, key) => {
        const original = (target as unknown as Record<string, unknown>)[key as string]
        if (typeof original !== 'function') return original
        return (...callArgs: unknown[]) => {
          adminCalls += 1
          return (original as (...rest: unknown[]) => unknown)(...callArgs)
        }
      },
    }) as ProjectMembersAdmin)

    const result = await call('project.list', {}, execCtx({ accountId: EVIL_ACCOUNT_ID }))
    expect(result.ok).toBe(false)
    expect(result.error).toBe('EXT_ACCESS_SCOPE_REQUIRED')
    expect(adminCalls).toBe(0)
  })

  it('无已提交空间（围栏 kind null）→ EXT_ACCESS_SCOPE_REQUIRED', async () => {
    setProjectMembersAdminForTests(unusedAdmin())
    setRuntimeActiveProductSpace(null)
    const result = await call('project.list', {}, execCtx())
    expect(result.ok).toBe(false)
    expect(result.error).toBe('EXT_ACCESS_SCOPE_REQUIRED')
  })
})

describe('project executors — fileEditPolicy 与入参校验（AC-C4-11/12）', () => {
  it('AC-C4-11: 个人空间 project.update 传 fileEditPolicy 得 validation_error 含字段路径，未调服务层', async () => {
    commitPersonalFence()
    let adminCalls = 0
    setProjectMembersAdminForTests(new Proxy(unusedAdmin(), {
      get: (target, key) => {
        const original = (target as unknown as Record<string, unknown>)[key as string]
        if (typeof original !== 'function') return original
        return (...callArgs: unknown[]) => {
          adminCalls += 1
          return (original as (...rest: unknown[]) => unknown)(...callArgs)
        }
      },
    }) as ProjectMembersAdmin)

    const result = await call(
      'project.update',
      { projectId: PROJECT_ID, fileEditPolicy: 'managers' },
      execCtx({ productSpaceId: PERSONAL_SPACE_ID }),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toBe('validation_error')
    expect(result.message).toContain('fileEditPolicy:')
    expect(result.message).toContain('个人空间')
    expect(adminCalls).toBe(0)
    expect(memberPushes()).toHaveLength(0)
  })

  it('AC-C4-11: 企业空间 project.update 携带 fileEditPolicy 走 r3 命令', async () => {
    const updateCalls: Array<{ command: unknown }> = []
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      updateProject: async (_org, _projectId, command) => {
        updateCalls.push({ command })
        return ENTERPRISE_MUTATION
      },
    })
    const result = await call(
      'project.update',
      { projectId: PROJECT_ID, fileEditPolicy: 'managers', name: '改名' },
      execCtx(),
    )
    expect(result.ok).toBe(true)
    expect(updateCalls).toEqual([{ command: { name: '改名', fileEditPolicy: 'managers' } }])
  })

  it('AC-C4-12: colleague_search 边界——q 129 字符、limit 0 与 51 被拒且带字段路径', async () => {
    setProjectMembersAdminForTests(unusedAdmin())
    for (const args of [
      { projectId: PROJECT_ID, q: 'a'.repeat(129) },
      { projectId: PROJECT_ID, limit: 0 },
      { projectId: PROJECT_ID, limit: 51 },
    ]) {
      const result = await call('project.colleagueSearch', args, execCtx())
      expect(result.ok).toBe(false)
      expect(result.error).toBe('validation_error')
      // message 带字段路径（POO-361）。
      expect(result.message).toMatch(/^(q|limit):/)
    }
  })

  it('AC-C4-12: colleague_search 命中与 limit 截断符合预期（null 显示名不命中，游标翻页到底）', async () => {
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listOrganizationColleagues: async () => COLLEAGUES_RESPONSE,
    })
    const page1 = await call('project.colleagueSearch', { projectId: PROJECT_ID, q: '张', limit: 1 }, execCtx())
    expect(page1.ok).toBe(true)
    const data1 = page1.data as { colleagues: Array<{ accountId: string }>; nextCursor: string | null; total: number }
    expect(data1.total).toBe(2)
    expect(data1.colleagues.map(colleague => colleague.accountId)).toEqual(['user-1'])
    expect(data1.nextCursor).not.toBeNull()

    const page2 = await call('project.colleagueSearch', { projectId: PROJECT_ID, q: '张', limit: 5, cursor: data1.nextCursor! }, execCtx())
    expect(page2.ok).toBe(true)
    const data2 = page2.data as { colleagues: Array<{ accountId: string }>; nextCursor: string | null }
    expect(data2.colleagues.map(colleague => colleague.accountId)).toEqual(['user-2'])
    expect(data2.nextCursor).toBeNull()
  })

  it('审查 P3-2：colleague_search 不分大小写（大写查询命中小写/混合大小写名，对齐渲染侧 useProjectColleagues）', async () => {
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      listOrganizationColleagues: async () => ({
        contractVersion: PROJECT_CONTRACT_VERSION,
        organizationEnterpriseId: ORG_ID,
        colleagues: [
          { accountId: 'user-10', displayName: 'alex chen', organizationRole: 'member', avatarUrl: null },
          { accountId: 'user-11', displayName: 'Alex Chen', organizationRole: 'member', avatarUrl: null },
          { accountId: 'user-12', displayName: null, organizationRole: 'member', avatarUrl: null },
        ],
      }),
    })
    const result = await call('project.colleagueSearch', { projectId: PROJECT_ID, q: 'ALEX', limit: 10 }, execCtx())
    expect(result.ok).toBe(true)
    const data = result.data as { colleagues: Array<{ accountId: string }>; total: number }
    // 大写 q 同时命中小写与混合大小写 displayName；null 显示名仍不命中。
    expect(data.total).toBe(2)
    expect(data.colleagues.map(colleague => colleague.accountId)).toEqual(['user-10', 'user-11'])
  })
})

describe('project executors — 变更推送恰一次（AC-C4-8/14）', () => {
  it('AC-C4-8: 每次成功变更后 projectMembers:changed 恰发一次；读 side 从不推', async () => {
    let created = 0
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      createProject: async () => {
        created += 1
        return { ...ENTERPRISE_MUTATION, project: { ...ENTERPRISE_PROJECT_ROW, id: `proj-${created}` } }
      },
      updateProject: async () => ENTERPRISE_MUTATION,
      addProjectMembers: async () => MEMBERS_RESPONSE,
      listProjects: async () => ENTERPRISE_LIST,
    })

    await call('project.list', {}, execCtx())
    await call('project.create', { name: '项目A' }, execCtx())
    await call('project.create', { name: '项目B' }, execCtx())
    await call('project.memberAdd', { projectId: PROJECT_ID, accountIds: ['user-2'], role: 'member' }, execCtx())

    // 三次成功变更 = 恰三次推送；list 从不推。
    expect(memberPushes()).toHaveLength(3)
    expect(memberPushes()[0]).toMatchObject({ kind: 'project', reason: 'create' })
    expect(memberPushes()[2]).toMatchObject({ kind: 'member', reason: 'member_add', projectIds: [PROJECT_ID] })
  })

  it('AC-C4-14: 推送字段与补丁 32 一致（v/scope/kind/reason/projectIds/source）', async () => {
    let roleResponse: UpdateProjectMemberResponse | null = null
    let removeResponse: RemoveProjectMemberResponse | null = null
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      updateProjectMember: async () => {
        roleResponse = { contractVersion: PROJECT_CONTRACT_VERSION, member: { ...MEMBER_ROW, role: 'manager' } }
        return roleResponse
      },
      removeProjectMember: async () => {
        removeResponse = { contractVersion: PROJECT_CONTRACT_VERSION, projectId: PROJECT_ID, members: [] }
        return removeResponse
      },
    })

    await call('project.memberUpdateRole', { projectId: PROJECT_ID, targetAccountId: 'user-1', role: 'manager' }, execCtx({ source: 'chat' }))
    await call('project.memberRemove', { projectId: PROJECT_ID, targetAccountId: 'user-1' }, execCtx({ source: 'cli-direct' }))

    expect(memberPushes()).toEqual([
      {
        v: 1,
        scope: { accountId: ACCOUNT_ID, productSpaceId: SPACE_ID },
        kind: 'member',
        reason: 'member_update_role',
        projectIds: [PROJECT_ID],
        source: 'chat',
      },
      {
        v: 1,
        scope: { accountId: ACCOUNT_ID, productSpaceId: SPACE_ID },
        kind: 'member',
        reason: 'member_remove',
        projectIds: [PROJECT_ID],
        source: 'cli-direct',
      },
    ])
    // 推送目标恒为 all。
    expect(server.pushed.every(entry => (entry.target as { to?: string }).to === 'all')).toBe(true)
  })

  it('create 的推送载荷带新项目 id、source 缺省兜底 cli-direct', async () => {
    setProjectMembersAdminForTests({
      ...unusedAdmin(),
      createProject: async () => ENTERPRISE_MUTATION,
    })
    await call('project.create', { name: '季度OKR整理' }, execCtx())
    const pushes = memberPushes()
    expect(pushes).toHaveLength(1)
    expect(pushes[0]).toMatchObject({
      v: 1,
      scope: { accountId: ACCOUNT_ID, productSpaceId: SPACE_ID },
      kind: 'project',
      reason: 'create',
      projectIds: [PROJECT_ID],
      source: 'cli-direct',
    })
  })
})

describe('聚合器装配（补丁 09）', () => {
  it('registerServerCoreCapabilityExecutors 注册 14 个清单内执行器（project 10 + library 4）', () => {
    const registeredBefore = new Set(registeredCapabilityExecutorIds())
    registerServerCoreCapabilityExecutors(deps, server)
    const registered = registeredCapabilityExecutorIds()
    // 域A 十条 + 域B 四条在装配后可见（无论其他卡是否已注册同一批）。
    for (const id of [
      'project.list', 'project.create', 'project.update', 'project.archive', 'project.restore',
      'project.memberList', 'project.colleagueSearch', 'project.memberAdd', 'project.memberUpdateRole', 'project.memberRemove',
      'library.search', 'library.read', 'library.list', 'library.upload',
    ]) {
      expect(registered).toContain(id)
      if (!registeredBefore.has(id)) unregisterCapabilityExecutor(id)
    }
  })
})
