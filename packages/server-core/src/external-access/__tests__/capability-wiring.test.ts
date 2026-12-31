/**
 * POO-673 C6 — 端到端接线与跨卡联调（AC-C6-2 与二轮审查点名项）。
 *
 * 全链用真件：真工具表（session-tools-core SESSION_TOOL_DEFS 过滤）→
 * 真 facade（capability-facade，逐次复核真值表）→ 真总闸
 * （invokeCapability：清单/调用方/计划模式/scope/高危确认/审计）→
 * 真执行器（域 A/B 聚合器装配的 project.* / library.*，服务交互走
 * setProjectMembersAdminForTests / setProjectContextAdminForTests 内存夹具
 * ——对照 project-executors.test.ts / library-executors.test.ts 的假 admin
 * 样式）→ 真审计（AuditLog 落盘 + append 观测）。
 *
 * 跨卡联调三件（二轮审查点名）：
 * - CLI 直调高危能力四态 × 审计（app-level 确认服务全装配：批准/拒绝/
 *   超时/断连各落自己的审计行，执行器只在批准态跑一次）；
 * - 配对 headless 回合端到端（polo send 盖章链真件：sessions:sendMessage
 *   handler 盖章 → SessionManager claim 绑定 activeTurn 三值 → facade
 *   分流 app-level → 应用级卡批准 → 审计 cli-turn+pairId——pairId 携带
 *   验证真实链，不是 mock 三值）；
 * - CLI 直调 library.upload onConflict 三态经总闸（error/replace/
 *   keep_both 全走真门禁 + 真执行器 + 审计）。
 *
 * 已知替身（如实登记）：高危能力第一批只有 electron-main 的三个飞书连接
 * 器执行器，server-core 测试进程装不到——四态/配对回合用例以清单内
 * connector.feishu.connect 注册进程内替身执行器（其余全链真件）；真连接
 * 器执行器与 main 侧装配由 AC-C5 系列测试覆盖。
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setupI18n } from '@polo-ai/shared/i18n'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { PushTarget } from '@polo-ai/shared/protocol'
import type {
  AuditLine,
  ListProjectsResponse,
  ProjectMutationResponse,
  ProjectSummary,
  SendMessageOptions,
} from '@polo-ai/shared/protocol'
import {
  PROJECT_CONTRACT_VERSION,
} from '@polo-ai/shared/protocol'
import { updateProductSpaceContextStorage } from '@polo-ai/shared/config'
import type { TrustedProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import { PRODUCT_SPACE_CONTRACT_VERSION } from '@polo-ai/shared/product-spaces'
import { EXPOSED_CAPABILITIES, SESSION_TOOL_TO_CAPABILITY } from '@polo-ai/shared/capabilities'
import {
  getSessionToolDefs,
  getToolDefsAsJsonSchema,
} from '@polo-ai/session-tools-core'
import type { RequestContext, RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { ISessionManager } from '../../handlers/session-manager-interface'
import {
  setRuntimeActiveProductSpace,
  setRuntimeActiveProductSpaceAccount,
} from '../../runtime/product-space-executions'
import {
  setSyncTrustedProductSpaceAccountId,
  setTrustedProductSpaceAccountProvider,
} from '../../handlers/rpc/trusted-product-space-account'
import {
  resetProjectMembersActiveProductSpaceReaderForTests,
  resetProjectMembersAdminForTests,
  setProjectMembersActiveProductSpaceReaderForTests,
  setProjectMembersAdminForTests,
} from '../../project-members/service'
import type { ProjectMembersAdmin } from '../../project-members/admin-client'
import {
  resetProjectContextActiveProductSpaceReaderForTests,
  resetProjectContextAdminForTests,
  setProjectContextActiveProductSpaceReaderForTests,
  setProjectContextAdminForTests,
} from '../../project-context/service'
import type { ProjectContextAdmin } from '../../project-context/admin-client'
import { PairStore, hashPairSecret } from '../pair-store'
import { AuditLog } from '../audit'
import { AppLevelConfirmationService } from '../confirmation'
import type { AppLevelConfirmPresentation } from '../confirmation'
import { invokeCapability, registerCapabilityExecutor, configureCapabilityGate, resetCapabilityGate, registeredCapabilityExecutorIds, unregisterCapabilityExecutor } from '../capability-registry'
import { registerServerCoreCapabilityExecutors } from '../executors/index'
import { createCapabilityToolsFacade } from '../capability-facade'
import type { CapabilityTurnFacts } from '../capability-facade'
import { computeCapabilityToolsEligibility } from '../../sessions/capability-eligibility'

// ============================================================
// 共享夹具常量（对照 project-executors / library-executors 测试）
// ============================================================

const ACCOUNT_ID = 'account-c6'
const SPACE_ID = 'space-c6'
const PERSONAL_SPACE_ID = 'space-c6-personal'
const ORG_ID = 'ent-c6'
const PROJECT_ID = 'proj-c6'
const WORKSPACE_ID = 'ws-c6'

const ENTERPRISE_SPACE = {
  id: SPACE_ID,
  kind: 'enterprise',
  enterpriseId: ORG_ID,
  name: 'C6 集成空间',
  role: 'owner',
  accessMode: 'active',
  payer: { kind: 'enterprise', enterpriseId: ORG_ID },
} as unknown as TrustedProductSpaceSummary

const ENTERPRISE_PROJECT_ROW: ProjectSummary = {
  id: PROJECT_ID,
  organizationEnterpriseId: ORG_ID,
  organizationProductSpaceId: SPACE_ID,
  name: 'C6 接线项目',
  purpose: '集成收口',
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

const ENTERPRISE_MUTATION: ProjectMutationResponse = {
  contractVersion: PROJECT_CONTRACT_VERSION,
  project: ENTERPRISE_PROJECT_ROW,
}

function unusedPmAdmin(): ProjectMembersAdmin {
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

function fakeServer(): RpcServer & { pushed: Array<{ channel: string; target: PushTarget; args: unknown[] }> } {
  const pushed: Array<{ channel: string; target: PushTarget; args: unknown[] }> = []
  return {
    pushed,
    handle: () => {},
    push: (channel: string, target: PushTarget, ...args: unknown[]) => { pushed.push({ channel, target, args }) },
    invokeClient: async () => null,
    hasClientCapability: () => false,
    findClientsWithCapability: () => [],
  } as unknown as RpcServer & { pushed: Array<{ channel: string; target: PushTarget; args: unknown[] }> }
}

function makeDeps(): HandlerDeps<ISessionManager> {
  return {
    sessionManager: { getWorkspaces: () => [{ id: WORKSPACE_ID }] },
    platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
  } as unknown as HandlerDeps<ISessionManager>
}

// ============================================================
// harness：真 PairStore / AuditLog（观测 append）/ ConfirmationService
// ============================================================

let root: string
let pairStore: PairStore
let audit: AuditLog
const auditLines: AuditLine[] = []
const presentations: AppLevelConfirmPresentation[] = []
let confirmations: AppLevelConfirmationService

function seedApprovedPair(pairId = 'pair-c6', name = 'dev-cli'): void {
  pairStore.requestPair({ pairId, name, secretHash: hashPairSecret(`secret-${pairId}`), workspaceId: WORKSPACE_ID })
  pairStore.approvePair(pairId, { accountId: ACCOUNT_ID, workspaceId: WORKSPACE_ID })
}

function commitEnterpriseFence(): void {
  setRuntimeActiveProductSpace(SPACE_ID, 'enterprise')
  setRuntimeActiveProductSpaceAccount(ACCOUNT_ID)
  setSyncTrustedProductSpaceAccountId(ACCOUNT_ID)
  setTrustedProductSpaceAccountProvider(async () => ACCOUNT_ID)
  setProjectMembersActiveProductSpaceReaderForTests((id, productSpaceId) =>
    id === ACCOUNT_ID && productSpaceId === SPACE_ID ? ENTERPRISE_SPACE : null)
  setProjectContextActiveProductSpaceReaderForTests((id, productSpaceId) =>
    id === ACCOUNT_ID && productSpaceId === SPACE_ID ? ENTERPRISE_SPACE : null)
  updateProductSpaceContextStorage(ACCOUNT_ID, {
    verifiedContext: {
      list: {
        contractVersion: PRODUCT_SPACE_CONTRACT_VERSION,
        personalProductSpaceId: PERSONAL_SPACE_ID as never,
        productSpaces: [
          {
            id: PERSONAL_SPACE_ID as never,
            kind: 'personal' as const,
            name: '我的空间',
            accessMode: 'active' as const,
            payer: { kind: 'account' as const },
          },
          {
            id: SPACE_ID as never,
            kind: 'enterprise' as const,
            enterpriseId: ORG_ID as never,
            name: 'C6 集成空间',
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

beforeEach(() => {
  setupI18n()
  root = mkdtempSync(join(tmpdir(), 'extaccess-wiring-'))
  pairStore = new PairStore(join(root, 'external-access', 'pairs.json'), { now: () => new Date('2026-01-01T00:00:00Z') })
  const auditSpy = new AuditLog(join(root, 'external-access', 'audit.jsonl'))
  const realAppend = auditSpy.append.bind(auditSpy)
  auditSpy.append = (input: Parameters<AuditLog['append']>[0]) => {
    const line = realAppend(input)
    if (line) auditLines.push(line)
    return line
  }
  audit = auditSpy
  auditLines.length = 0
  presentations.length = 0
  confirmations = new AppLevelConfirmationService({
    present: presentation => { presentations.push(presentation) },
  })
  configureCapabilityGate({
    pairStore,
    audit,
    confirmations,
    resolveScope: () => ({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, workspaceId: WORKSPACE_ID }),
    resolveChatProjectId: () => PROJECT_ID,
  })
  registerServerCoreCapabilityExecutors(makeDeps(), fakeServer())
  commitEnterpriseFence()
})

afterEach(() => {
  for (const id of registeredCapabilityExecutorIds()) {
    unregisterCapabilityExecutor(id)
  }
  resetCapabilityGate()
  resetProjectMembersAdminForTests()
  resetProjectMembersActiveProductSpaceReaderForTests()
  resetProjectContextAdminForTests()
  resetProjectContextActiveProductSpaceReaderForTests()
  setRuntimeActiveProductSpace(null)
  setRuntimeActiveProductSpaceAccount(null)
  setSyncTrustedProductSpaceAccountId(null)
  setTrustedProductSpaceAccountProvider(async () => null)
  updateProductSpaceContextStorage(ACCOUNT_ID, { verifiedContext: null })
  rmSync(root, { recursive: true, force: true })
})

// ============================================================
// AC-C6-2：工具可见 → facade → invokeCapability → 执行器 → 审计
// ============================================================

describe('AC-C6-2 端到端接线：工具可见（allowPoloCapabilities）', () => {
  it('默认 fail closed：不带旗标一个能力工具都不在表里；带上旗标 13 个全可见且 capabilityId 双向对上', () => {
    expect(SESSION_TOOL_TO_CAPABILITY.size).toBe(13)
    const bare = getSessionToolDefs()
    for (const def of bare) {
      expect(def.capabilityId).toBeUndefined()
    }
    const armed = getSessionToolDefs({ allowPoloCapabilities: true })
    const armedCapability = armed.filter(def => def.capabilityId !== undefined)
    expect(armedCapability).toHaveLength(13)
    for (const def of armedCapability) {
      expect(SESSION_TOOL_TO_CAPABILITY.get(def.name)).toBe(def.capabilityId)
      const entry = EXPOSED_CAPABILITIES.find(candidate => candidate.id === def.capabilityId)
      expect(entry?.exits.sessionTool).toBe(def.name)
    }
    // Pi wire 形（mcp__session__ 前缀 JSON Schema）同样只在旗标开启时出现。
    const wire = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowPoloCapabilities: true })
    const wireNames = new Set(wire.map(def => def.name))
    for (const name of SESSION_TOOL_TO_CAPABILITY.keys()) {
      expect(wireNames.has(`mcp__session__${name}`)).toBe(true)
    }
    const bareWire = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' })
    for (const def of bareWire) {
      for (const name of SESSION_TOOL_TO_CAPABILITY.keys()) {
        expect(def.name).not.toBe(`mcp__session__${name}`)
      }
    }
  })

  it('真值表（可见性公式）与 SessionManager 同源：绑定当前空间的桌面主回合真，配对 headless 真，其余假', () => {
    const facts = (overrides: Partial<CapabilityTurnFacts>): boolean =>
      computeCapabilityToolsEligibility({
        invocationSource: 'desktop',
        hidden: false,
        isMini: false,
        sessionProductSpaceId: SPACE_ID,
        activeProductSpaceId: SPACE_ID,
        pairedCaller: false,
        ...overrides,
      })
    expect(facts({})).toBe(true)
    expect(facts({ hidden: true })).toBe(false)
    expect(facts({ isMini: true })).toBe(false)
    expect(facts({ sessionProductSpaceId: 'other-space' })).toBe(false)
    expect(facts({ activeProductSpaceId: null })).toBe(false)
    expect(facts({ invocationSource: 'headless', pairedCaller: true })).toBe(true)
    expect(facts({ invocationSource: 'headless', pairedCaller: false })).toBe(false)
    expect(facts({ invocationSource: 'messaging' })).toBe(false)
    expect(facts({ invocationSource: 'automation' })).toBe(false)
  })
})

describe('AC-C6-2 端到端接线：facade → 总闸 → 真执行器 → 审计', () => {
  function desktopFacade(overrides: Partial<CapabilityTurnFacts> = {}) {
    const facts: CapabilityTurnFacts = {
      invocationSource: 'desktop',
      hidden: false,
      isMini: false,
      sessionProductSpaceId: SPACE_ID,
      activeProductSpaceId: SPACE_ID,
      pairedCaller: false,
      pairId: undefined,
      planMode: false,
      ...overrides,
    }
    let confirmCalls = 0
    const facade = createCapabilityToolsFacade({
      sessionId: 'sess-c6',
      resolveTurnFacts: () => ({ ...facts }),
      presentConfirm: async () => {
        confirmCalls += 1
        return true
      },
      resolveTurnAbortSignal: () => undefined,
    })
    return { facade, confirmCalls: () => confirmCalls }
  }

  it('全链正路：facade.invoke(project.list) → 真执行器（假 admin）→ ok + 审计 allowed 行', async () => {
    setProjectMembersAdminForTests({ ...unusedPmAdmin(), listProjects: async () => ENTERPRISE_LIST })
    const { facade, confirmCalls } = desktopFacade()
    const result = await facade.invoke({ capabilityId: 'project.list', args: {} })
    expect(result.ok).toBe(true)
    expect((result.data as { projects: Array<{ id: string }> }).projects[0]!.id).toBe(PROJECT_ID)
    expect(confirmCalls()).toBe(0)
    // 审计行：真 AuditLog 落盘的 allowed 行带结构化摘要键与会话归因。
    const row = auditLines.at(-1)!
    expect(row).toMatchObject({
      outcome: 'allowed',
      source: 'chat',
      capability: 'project.list',
      sessionId: 'sess-c6',
    })
    expect(row.summaryKey).toBe('capability.project.list.summary.default')
    expect(row.summary.length).toBeGreaterThan(0)
    expect(row.summary.length).toBeLessThanOrEqual(200)
  })

  it('VISIBILITY 逐次复核：回合中途失权 → facade 直接拒，执行器零调用、审计零新行', async () => {
    setProjectMembersAdminForTests({ ...unusedPmAdmin(), listProjects: async () => ENTERPRISE_LIST })
    const facts: CapabilityTurnFacts = {
      invocationSource: 'desktop',
      hidden: false,
      isMini: false,
      sessionProductSpaceId: SPACE_ID,
      activeProductSpaceId: SPACE_ID,
      pairedCaller: false,
      pairId: undefined,
      planMode: false,
    }
    let executorCalls = 0
    // 聚合器已在 beforeEach 注册真 project.list 执行器——换成本文件的计数
    // 替身（先卸载，注册表对重复注册抛错）。
    unregisterCapabilityExecutor('project.list')
    registerCapabilityExecutor('project.list', async () => {
      executorCalls += 1
      return { ok: true, data: null, message: 'ok' }
    })
    const facade = createCapabilityToolsFacade({
      sessionId: 'sess-c6',
      resolveTurnFacts: () => ({ ...facts }),
      presentConfirm: async () => true,
      resolveTurnAbortSignal: () => undefined,
    })
    const okResult = await facade.invoke({ capabilityId: 'project.list', args: {} })
    expect(okResult.ok).toBe(true)
    expect(executorCalls).toBe(1)
    const auditLength = auditLines.length

    // 回合中途被切空间（现读真值表翻假）→ 拒在 facade，不进总闸。
    facts.activeProductSpaceId = 'other-space'
    const refused = await facade.invoke({ capabilityId: 'project.list', args: {} })
    expect(refused).toMatchObject({ ok: false, error: 'EXT_ACCESS_CAPABILITY_UNAVAILABLE' })
    expect(executorCalls).toBe(1)
    expect(auditLines.length).toBe(auditLength)
  })

  it('计划模式拒写走 facade 之后的总闸兜底：plan_mode_read_only，确认卡从未弹出', async () => {
    let createCalls = 0
    setProjectMembersAdminForTests({
      ...unusedPmAdmin(),
      createProject: async () => {
        createCalls += 1
        return ENTERPRISE_MUTATION
      },
    })
    const { facade, confirmCalls } = desktopFacade({ planMode: true })
    const refused = await facade.invoke({ capabilityId: 'project.create', args: { name: 'X' } })
    expect(refused).toMatchObject({ ok: false, error: 'plan_mode_read_only' })
    expect(confirmCalls()).toBe(0)
    expect(createCalls).toBe(0)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'denied', errorCode: 'plan_mode_read_only' })
  })

  it('盖章缺口 fail closed（真实 facade 侧）：配对 headless 回合缺 pairId → PAIR_REQUIRED', async () => {
    seedApprovedPair()
    const { facade } = desktopFacade({ invocationSource: 'headless', pairedCaller: true })
    const refused = await facade.invoke({ capabilityId: 'project.list', args: {} })
    expect(refused).toMatchObject({ ok: false, error: 'EXT_ACCESS_PAIR_REQUIRED' })
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'denied', errorCode: 'EXT_ACCESS_PAIR_REQUIRED', source: 'cli-turn' })
  })
})

// ============================================================
// 跨卡联调（二轮审查点名）：CLI 直调 × 配对回合 × library.upload
// ============================================================

describe('跨卡联调：CLI 直调高危四态 × 审计（app-level 全装配）', () => {
  let executorCalls: number

  beforeEach(() => {
    executorCalls = 0
    registerCapabilityExecutor('connector.feishu.connect', async () => {
      executorCalls += 1
      return { ok: true, data: { started: true }, message: 'started' }
    })
    seedApprovedPair()
  })

  const cliInvoke = () => invokeCapability({
    id: 'connector.feishu.connect',
    args: {},
    caller: { kind: 'cli', pairId: 'pair-c6', clientId: 'client-c6' },
    confirm: { kind: 'app-level', callerClientId: 'client-c6' },
  })

  it('批准：present → resolveConfirm(true) → 执行器恰一次 → 审计 confirm_approved（pairId/pairName 归因）', async () => {
    const pending = cliInvoke()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(presentations).toHaveLength(1)
    expect(presentations[0]).toMatchObject({ capabilityId: 'connector.feishu.connect', source: 'cli-direct', pairId: 'pair-c6', pairName: 'dev-cli' })
    expect(confirmations.resolveConfirm(presentations[0]!.requestId, true)).toBe(true)
    const result = await pending
    expect(result.ok).toBe(true)
    expect(executorCalls).toBe(1)
    expect(auditLines.at(-1)).toMatchObject({
      outcome: 'confirm_approved',
      source: 'cli-direct',
      capability: 'connector.feishu.connect',
      pairId: 'pair-c6',
      pairName: 'dev-cli',
    })
  })

  it('拒绝：resolveConfirm(false) → CONFIRM_DENIED、执行器零调用 → 审计 confirm_denied', async () => {
    const pending = cliInvoke()
    await new Promise(resolve => setTimeout(resolve, 10))
    confirmations.resolveConfirm(presentations[0]!.requestId, false)
    const result = await pending
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_DENIED' })
    expect(executorCalls).toBe(0)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_denied', errorCode: 'EXT_ACCESS_CONFIRM_DENIED' })
  })

  it('超时：呈现无人应答 → CONFIRM_TIMEOUT、执行器零调用 → 审计 confirm_timeout', async () => {
    configureCapabilityGate({ confirmations: new AppLevelConfirmationService({ present: () => {}, defaultTimeoutMs: 60 }) })
    const result = await cliInvoke()
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_TIMEOUT' })
    expect(executorCalls).toBe(0)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_timeout', errorCode: 'EXT_ACCESS_CONFIRM_TIMEOUT' })
  })

  it('断连：cancelConfirmsForClient → CONFIRM_UNAVAILABLE、执行器零调用 → 审计 confirm_unavailable（AC-C1-19 经总闸复核）', async () => {
    const pending = cliInvoke()
    await new Promise(resolve => setTimeout(resolve, 10))
    confirmations.cancelConfirmsForClient('client-c6')
    const result = await pending
    expect(result).toMatchObject({ ok: false, error: 'EXT_ACCESS_CONFIRM_UNAVAILABLE' })
    expect(executorCalls).toBe(0)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'confirm_unavailable', errorCode: 'EXT_ACCESS_CONFIRM_UNAVAILABLE' })
  })

  it('对照：standard 能力 CLI 直调无确认直通（审计 allowed）', async () => {
    setProjectMembersAdminForTests({ ...unusedPmAdmin(), listProjects: async () => ENTERPRISE_LIST })
    const result = await invokeCapability({
      id: 'project.list',
      args: {},
      caller: { kind: 'cli', pairId: 'pair-c6', clientId: 'client-c6' },
      confirm: { kind: 'app-level', callerClientId: 'client-c6' },
    })
    expect(result.ok).toBe(true)
    expect(presentations).toHaveLength(0)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'allowed', source: 'cli-direct', capability: 'project.list' })
  })
})

describe('跨卡联调：library.upload onConflict 三态经总闸（C2 CLI 直调 → C1 门禁 → C4 域B 执行器）', () => {
  let fixtureRoot: string
  let realFetch: typeof globalThis.fetch | null

  const ASSET_ROW = {
    id: 'as-c6',
    name: '同名文件.md',
    tags: [],
    uploaderUserId: 'u1',
    uploaderDisplayName: '用户',
    source: { kind: 'file', note: null },
    status: 'active',
    currentVersion: 2,
    revision: 7,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: { version: 2, sizeBytes: 5, mime: 'text/markdown', processing: 'indexed' },
  }
  const CALLS: { createAsset: unknown[][]; createUpload: unknown[][]; completeUpload: number } = { createAsset: [], createUpload: [], completeUpload: 0 }

  beforeEach(() => {
    // validateFilePath 的包容域是 home ∪ temp ∪ 允许目录；夹具随 home 前缀
    // （对照 library-executors.test.ts）。
    fixtureRoot = mkdtempSync(join(homedir(), '.polo-poo673-wiring-'))
    realFetch = null
    seedApprovedPair()
  })

  afterEach(() => {
    if (realFetch) globalThis.fetch = realFetch
    rmSync(fixtureRoot, { recursive: true, force: true })
  })

  function installPcAdmin(): void {
    CALLS.createAsset.length = 0
    CALLS.createUpload.length = 0
    CALLS.completeUpload = 0
    setProjectContextAdminForTests({
      capabilities: async () => ({
        featureEnabled: true,
        role: 'member',
        canManage: false,
        canShare: true,
        library: { status: 'ready' },
        limits: { maxUploadBytes: 5 * 1024 * 1024, downloadUrlTtlSeconds: 60 },
      }),
      listAssets: async () => ({ assets: [ASSET_ROW], canManage: false }),
      createAsset: async (space: string, project: string, input: Record<string, unknown>) => {
        CALLS.createAsset.push([space, project, input])
        return {
          assetId: `as-${String(input.name)}`,
          uploadId: 'up-c6',
          version: 1,
          uploadUrl: 'https://put.invalid/upload',
          method: 'PUT',
          requiredHeaders: { 'content-length': String(input.sizeBytes) },
          expiresAt: new Date().toISOString(),
          asset: {},
        }
      },
      createUpload: async (space: string, project: string, assetId: string, input: Record<string, unknown>) => {
        CALLS.createUpload.push([space, project, assetId, input])
        return {
          assetId,
          uploadId: 'up-c6-r',
          version: 1,
          uploadUrl: 'https://put.invalid/upload',
          method: 'PUT',
          requiredHeaders: { 'content-length': String(input.sizeBytes) },
          expiresAt: new Date().toISOString(),
          asset: {},
        }
      },
      completeUpload: async (space: string, project: string, assetId: string) => {
        CALLS.completeUpload += 1
        return { published: true, asset: { id: assetId, name: '同名文件.md', currentVersion: 3 } }
      },
    } as unknown as ProjectContextAdmin)
    realFetch = globalThis.fetch
    globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
        const reader = (init.body as ReadableStream<Uint8Array>).getReader()
        for (;;) {
          const { done } = await reader.read()
          if (done) break
        }
      }
      return { ok: true, status: 200, body: { cancel: async () => {} } }
    }) as unknown as typeof globalThis.fetch
  }

  const uploadThroughGate = (onConflict?: 'error' | 'replace' | 'keep_both') => {
    const filePath = join(fixtureRoot, '同名文件.md')
    return invokeCapability({
      id: 'library.upload',
      args: { projectId: PROJECT_ID, filePath, ...(onConflict !== undefined ? { onConflict } : {}) },
      caller: { kind: 'cli', pairId: 'pair-c6', clientId: 'client-c6' },
      confirm: { kind: 'app-level', callerClientId: 'client-c6' },
    })
  }

  it('默认 error：同名预检命中 → EXT_ACCESS_CONFLICT、未发起上传 → 审计 failed 带 errorCode', async () => {
    writeFileSync(join(fixtureRoot, '同名文件.md'), 'hello')
    installPcAdmin()
    const result = await uploadThroughGate()
    expect(result).toMatchObject({
      ok: false,
      error: 'EXT_ACCESS_CONFLICT',
      data: { conflicts: [{ name: '同名文件.md', assetId: 'as-c6' }] },
    })
    expect(CALLS.createAsset).toHaveLength(0)
    expect(CALLS.createUpload).toHaveLength(0)
    expect(CALLS.completeUpload).toBe(0)
    const row = auditLines.at(-1)!
    expect(row).toMatchObject({ outcome: 'failed', errorCode: 'EXT_ACCESS_CONFLICT', source: 'cli-direct', capability: 'library.upload' })
    // 审计摘要不落原始本地路径（只落 basename）。
    expect(row.summary).not.toContain(fixtureRoot)
    expect(row.summaryKey).toBe('capability.library.upload.summary.default')
  })

  it('replace：预检冻结 assetId+expectedRevision → 上传完成 → 审计 allowed', async () => {
    writeFileSync(join(fixtureRoot, '同名文件.md'), 'hello')
    installPcAdmin()
    const result = await uploadThroughGate('replace')
    expect(result.ok).toBe(true)
    expect((result.data as { mode: string }).mode).toBe('replace')
    expect(CALLS.createUpload).toHaveLength(1)
    expect(CALLS.createUpload[0]![2]).toBe('as-c6')
    expect((CALLS.createUpload[0]![3] as Record<string, unknown>).expectedRevision).toBe(7)
    expect(CALLS.createAsset).toHaveLength(0)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'allowed', source: 'cli-direct', capability: 'library.upload' })
  })

  it('keep_both：同名也走 create 同名新建 → 审计 allowed', async () => {
    writeFileSync(join(fixtureRoot, '同名文件.md'), 'hello')
    installPcAdmin()
    const result = await uploadThroughGate('keep_both')
    expect(result.ok).toBe(true)
    expect((result.data as { mode: string }).mode).toBe('create')
    expect(CALLS.createAsset).toHaveLength(1)
    expect(CALLS.createUpload).toHaveLength(0)
    expect(auditLines.at(-1)).toMatchObject({ outcome: 'allowed', source: 'cli-direct', capability: 'library.upload' })
  })
})

// ============================================================
// 跨卡联调：配对 headless 回合端到端（polo send 盖章链真件）
// ============================================================

describe('跨卡联调：polo send 盖章 → 配对 headless 回合 → 高危能力应用级卡（真实链）', () => {
  it('盖章（sessions handler）→ claim（SessionManager 绑定）→ facade app-level → 批准 → 审计 cli-turn+pairId', async () => {
    const { SessionManager } = await import('@polo-ai/server-core/sessions')
    const { createManagedSession } = await import('../../sessions/SessionManager.ts')
    const { getSessionFilePath, writeSessionJsonl } = await import('@polo-ai/shared/sessions')
    const { registerSessionsHandlers } = await import('../../handlers/rpc/sessions')
    type StoredSession = import('@polo-ai/shared/sessions').StoredSession

    const smRoot = mkdtempSync(join(tmpdir(), 'extaccess-wiring-sm-'))
    const sm = new SessionManager()
    sm.setEventSink(((() => {}) as never))

    try {
      const seedSession = (sessionId: string): void => {
        const filePath = getSessionFilePath(smRoot, sessionId)
        mkdirSync(dirname(filePath), { recursive: true })
        const stored = {
          id: sessionId,
          workspaceRootPath: smRoot,
          name: 'wiring session',
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          messages: [] as unknown as StoredSession['messages'],
          tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, contextTokens: 0 },
        } as StoredSession
        writeSessionJsonl(filePath, stored)
        const managed = createManagedSession(
          { id: sessionId, name: stored.name, createdAt: stored.createdAt },
          { id: 'ws_c6', name: 'WS', rootPath: smRoot, createdAt: Date.now() } as never,
          { productSpaceId: SPACE_ID, accountId: ACCOUNT_ID },
        )
        ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
      }

      // ---- 阶段 1：真 sessions:sendMessage handler 的盖章（polo send 的服务端半边）----
      const stamped: SendMessageOptions[] = []
      ;(sm as unknown as { sendMessage: unknown }).sendMessage = async (
        _sessionId: string,
        _message: string,
        _a: unknown,
        _s: unknown,
        options: SendMessageOptions,
        _existing: unknown,
        _retry: unknown,
        onAck?: (messageId: string) => void,
      ) => {
        stamped.push(options)
        onAck?.('c6-stamped')
        return undefined
      }
      const handlers = new Map<string, (ctx: RequestContext, ...args: unknown[]) => unknown>()
      const captureServer = {
        handle: (channel: string, handler: (ctx: RequestContext, ...args: unknown[]) => unknown) => { handlers.set(channel, handler) },
        push: () => {},
        invokeClient: async () => null,
        hasClientCapability: () => false,
        findClientsWithCapability: () => [],
      } as unknown as RpcServer
      registerSessionsHandlers(captureServer, {
        sessionManager: sm,
        platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      } as never)
      seedSession('wiring-stamp')
      await handlers.get(RPC_CHANNELS.sessions.SEND_MESSAGE)!(
        { clientId: 'c6-client', workspaceId: 'ws_c6', caller: { kind: 'paired', pairId: 'pair-c6' } } as RequestContext,
        'wiring-stamp',
        'hello',
        undefined,
        undefined,
        // 客户端伪造 pairedCaller:false + 伪造 pairId——服务端按 ctx.caller 盖章覆盖。
        { invocationSource: 'desktop', pairedCaller: false, pairedPairId: 'forged' } as SendMessageOptions,
      )
      // 盖章纪律：paired 自报 desktop 被钳为 headless+paired，配对身份取 ctx.caller.pairId。
      expect(stamped[0]).toMatchObject({ invocationSource: 'headless', pairedCaller: true, pairedPairId: 'pair-c6' })

      // ---- 阶段 2：真 SessionManager 的 claim 绑定（activeTurn 三值；steer 测试同款捕获点）----
      delete (sm as unknown as { sendMessage: unknown }).sendMessage
      const claims: Array<{ activeTurnSource: unknown; activeTurnPairedCaller: unknown; activeTurnPairId: unknown; hidden: unknown; isMini: unknown }> = []
      ;(sm as unknown as { getOrCreateAgent: unknown }).getOrCreateAgent = async (managedArg: { activeTurnSource?: unknown; activeTurnPairedCaller?: unknown; activeTurnPairId?: unknown; hidden?: unknown; systemPromptPreset?: unknown }) => {
        claims.push({
          activeTurnSource: managedArg.activeTurnSource,
          activeTurnPairedCaller: managedArg.activeTurnPairedCaller,
          activeTurnPairId: managedArg.activeTurnPairId,
          hidden: managedArg.hidden,
          isMini: managedArg.systemPromptPreset === 'mini',
        })
        throw new Error('stop the turn here — claim binding is what we chain')
      }
      seedSession('wiring-replay')
      await sm.sendMessage('wiring-replay', 'paired turn', undefined, undefined, stamped[0]!).catch(() => {})
      expect(claims[0]).toMatchObject({
        activeTurnSource: 'headless',
        activeTurnPairedCaller: true,
        activeTurnPairId: 'pair-c6',
      })

      // ---- 阶段 3：捕获到的真值 → 真 facade（分流 app-level）→ 真总闸 → 应用级卡批准 → 审计 ----
      seedApprovedPair('pair-c6')
      registerCapabilityExecutor('connector.feishu.connect', async () => ({ ok: true, data: { started: true }, message: 'started' }))
      const claim = claims[0]!
      const facade = createCapabilityToolsFacade({
        sessionId: 'wiring-replay',
        resolveTurnFacts: () => ({
          invocationSource: claim.activeTurnSource as CapabilityTurnFacts['invocationSource'],
          hidden: claim.hidden as boolean | undefined,
          isMini: claim.isMini as boolean | undefined,
          sessionProductSpaceId: SPACE_ID,
          activeProductSpaceId: SPACE_ID,
          pairedCaller: claim.activeTurnPairedCaller === true,
          pairId: claim.activeTurnPairId as string | undefined,
          planMode: false,
        }),
        presentConfirm: async () => {
          throw new Error('桌面呈现守卫恒抛——配对 headless 回合必须走应用级卡（补丁 18 表）')
        },
        resolveTurnAbortSignal: () => undefined,
      })
      const pending = facade.invoke({ capabilityId: 'connector.feishu.connect', args: {} })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(presentations).toHaveLength(1)
      // 卡面：应用级来源 cli-turn、带 pairId 与 sessionId（会话上下文呈现）。
      expect(presentations[0]).toMatchObject({
        source: 'cli-turn',
        pairId: 'pair-c6',
        pairName: 'dev-cli',
        sessionId: 'wiring-replay',
        capabilityId: 'connector.feishu.connect',
      })
      expect(confirmations.resolveConfirm(presentations[0]!.requestId, true)).toBe(true)
      const result = await pending
      expect(result.ok).toBe(true)
      expect(auditLines.at(-1)).toMatchObject({
        outcome: 'confirm_approved',
        source: 'cli-turn',
        capability: 'connector.feishu.connect',
        sessionId: 'wiring-replay',
        pairId: 'pair-c6',
        pairName: 'dev-cli',
      })
    } finally {
      ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.clear()
      const queue = (sm as unknown as { sessionStorage: { persistenceQueue: { cancel: (id: string) => void } } }).sessionStorage.persistenceQueue
      try { queue.cancel('extaccess-wiring') } catch { /* ignore */ }
      rmSync(smRoot, { recursive: true, force: true })
    }
  })
})
