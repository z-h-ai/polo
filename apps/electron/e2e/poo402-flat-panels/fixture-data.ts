/**
 * POO-402 U5 flat-panels e2e harness fixture data. Copied from the
 * poo398-left-sidebar harness (same split: the ONE source shared by the
 * renderer host page — sessions seeded through the production atoms — and the
 * main-process fixture store served through the pc / pm IPC stubs).
 *
 * POO-402 addition: the PROGRAMMABLE composer directory datasets
 * (default / many / noprompts / noskills / fail) behind the two directory
 * RPCs the flat panels read:
 *   - pskillListCallable → { skills: ProjectCallableSkill[] } (wire shape,
 *     source only 'project' | 'space' — this card does not test system rows)
 *   - ppromptList        → ListProjectPromptsResponse (contract r1)
 * The orchestrator picks the dataset before each load; the host page never
 * sees the switch (the atoms re-fetch on mount/picker-open).
 */
import type { Message, Session } from '../../src/shared/types'
import type {
  ListProjectSkillsResponse,
  PcAssetDto,
  PcCapabilitiesResponse,
  PmProductSpacesListR3Response,
  ProjectCallableSkill,
  ProjectSkillGetLocalStateResult,
} from '@polo-ai/shared/protocol'
import type { EnterpriseId, ProductSpaceId } from '@polo-ai/shared/product-spaces'

/** Fixture sessions/messages carry runtime extras the production types omit. */
type FixtureSession = Session & Record<string, unknown>
type FixtureMessage = Message & Record<string, unknown>

export const WORKSPACE_ID = 'ws-apollo'
export const PRODUCT_SPACE_ID = 'ps-apollo'
export const ACCOUNT_ID = 'acct-lin-01'
export const CURRENT_USER_ID = 'u-lin-01'
export const PERSONAL_SPACE_ID = 'ps-personal-lin'
export const ENTERPRISE_ID = 'ent-apollo-01'

/** The enterprise project the evidence session belongs to. */
export const PROJECT_ID = 'prj-apollo-platform'

export const SESSION_PROJECT = 'sess-p402-prj-main'
export const SESSION_PERSONAL = 'sess-p402-personal'

const iso = (s: string) => s

/** The committed enterprise space (same shape as poo196's context value). */
export const productSpaceContextValue = {
  accountId: ACCOUNT_ID,
  activeProductSpaceId: PRODUCT_SPACE_ID,
  activeProductSpace: {
    id: PRODUCT_SPACE_ID,
    kind: 'enterprise' as const,
    enterpriseId: ENTERPRISE_ID,
    name: 'Apollo 项目空间',
    role: 'manager' as const,
    accessMode: 'active' as const,
    payer: { enterpriseId: ENTERPRISE_ID, plan: 'enterprise' },
  },
  productSpaces: [
    {
      id: PRODUCT_SPACE_ID,
      kind: 'enterprise' as const,
      enterpriseId: ENTERPRISE_ID,
      name: 'Apollo 项目空间',
      role: 'manager' as const,
      accessMode: 'active' as const,
      payer: { enterpriseId: ENTERPRISE_ID, plan: 'enterprise' },
    },
    {
      id: PERSONAL_SPACE_ID,
      kind: 'personal' as const,
      name: '我的空间',
      accessMode: 'active' as const,
      payer: { userId: ACCOUNT_ID, plan: 'pro' },
    },
  ],
  allProductSpaces: [
    {
      id: PRODUCT_SPACE_ID,
      kind: 'enterprise' as const,
      enterpriseId: ENTERPRISE_ID,
      name: 'Apollo 项目空间',
      role: 'manager' as const,
      accessMode: 'active' as const,
      payer: { enterpriseId: ENTERPRISE_ID, plan: 'enterprise' },
    },
    {
      id: PERSONAL_SPACE_ID,
      kind: 'personal' as const,
      name: '我的空间',
      accessMode: 'active' as const,
      payer: { userId: ACCOUNT_ID, plan: 'pro' },
    },
  ],
  membershipListVerified: true,
  personalProductSpaceId: PERSONAL_SPACE_ID,
  productSpaceContextKey: `${ACCOUNT_ID}::${PRODUCT_SPACE_ID}::7`,
  contextVersion: 7,
  pendingSwitch: null,
  onSelectProductSpace: () => {},
  onRecoverActiveProductSpace: async () => true,
  onConfirmStopAndSwitch: () => {},
  onRetryFailedStops: () => {},
  onRetryTargetLoad: () => {},
  onCancelSwitch: () => {},
  onDismissTargetAccessLost: () => {},
  onStopSwitchExecution: () => {},
}

/** The project tab payload (POO-205 openProjectTabAtom shape). */
export const projectMainTab = {
  projectId: PROJECT_ID,
  name: 'Apollo 数字化平台',
  purpose: '统一门户与数据中台的交付项目，当前处于 2.4 迭代窗口。',
  organizationEnterpriseId: ENTERPRISE_ID,
  organizationProductSpaceId: PRODUCT_SPACE_ID,
  myRole: 'manager' as const,
}

/** The directory read behind pmListProjects (contract poo205-contract-r1) —
 * the single evidence project keeps the tab strip consistent. */
export function listProjectsResponse() {
  return {
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: ENTERPRISE_ID,
    projects: [
      {
        id: projectMainTab.projectId,
        organizationEnterpriseId: projectMainTab.organizationEnterpriseId,
        organizationProductSpaceId: projectMainTab.organizationProductSpaceId,
        name: projectMainTab.name,
        purpose: projectMainTab.purpose,
        createdByAccountId: ACCOUNT_ID,
        createdAt: iso('2026-09-02T14:00:00+08:00'),
        updatedAt: iso('2026-10-31T09:30:00+08:00'),
        myRole: projectMainTab.myRole,
        memberCount: 6,
      },
    ],
  }
}

/** POO-269 U8-F contract-typed mount answers (hand-copied contract version). */
export const CLIENT_ENTERPRISE_CONTRACT_VERSION = 'poo196-client-enterprise-r3'

const enterpriseSpaceId = PRODUCT_SPACE_ID as ProductSpaceId
const personalSpaceId = PERSONAL_SPACE_ID as ProductSpaceId
const fixtureEnterpriseId = ENTERPRISE_ID as EnterpriseId

/** pskill:list — ListProjectSkillsResponse with zero rows. */
export function emptyProjectSkillsListResponse(projectId: string): ListProjectSkillsResponse {
  return {
    contractVersion: 2,
    projectId,
    revision: '0'.repeat(64),
    skills: [],
    enablements: [],
    pendingReviewCount: 0,
  }
}

/** pskill:getLocalState — ProjectSkillGetLocalStateResult, no working copies. */
export function emptyProjectSkillsLocalStateResponse(): ProjectSkillGetLocalStateResult {
  return { skills: [] }
}

/** pm:listProductSpacesR3 — negotiated envelope consistent with the fixture
 * space (see poo398 fixture-data for the full boundary notes). */
export function fixtureProductSpacesR3Response(): PmProductSpacesListR3Response {
  return {
    contractVersion: CLIENT_ENTERPRISE_CONTRACT_VERSION,
    spaces: {
      contractVersion: 1,
      personalProductSpaceId: personalSpaceId,
      productSpaces: [
        {
          id: enterpriseSpaceId,
          kind: 'enterprise',
          enterpriseId: fixtureEnterpriseId,
          name: 'Apollo 项目空间',
          role: 'manager',
          accessMode: 'active',
          payer: { kind: 'enterprise', enterpriseId: fixtureEnterpriseId },
        },
        {
          id: personalSpaceId,
          kind: 'personal',
          name: '我的空间',
          accessMode: 'active',
          payer: { kind: 'account' },
        },
      ],
    },
    enterpriseSummaries: [
      {
        productSpaceId: enterpriseSpaceId,
        enterpriseId: fixtureEnterpriseId,
        enterpriseKind: 'organization',
      },
    ],
  }
}

/* ── POO-402 可编程目录夹具：五个数据集 ───────────────────────────────────── */

export type DirectoryDataset = 'default' | 'many' | 'noprompts' | 'noskills' | 'fail'
export const DIRECTORY_DATASETS: DirectoryDataset[] = ['default', 'many', 'noprompts', 'noskills', 'fail']

const skill = (s: {
  slug: string
  name: string
  description: string
  icon?: string | null
  source: 'project' | 'space'
  skillId?: string | null
  spaceName?: string | null
}): ProjectCallableSkill => ({
  slug: s.slug,
  name: s.name,
  description: s.description,
  icon: s.icon ?? null,
  source: s.source,
  skillId: s.skillId ?? null,
  spaceName: s.spaceName ?? null,
})

/** default：2 项目技能 + 1 空间技能。三条 slug/名称/描述互异；一条 emoji 图标
 *  （会议纪要整理）、一条 URL 图标（数据整理，拼音首字母 sjzl 可筛）。 */
const DEFAULT_SKILLS: ProjectCallableSkill[] = [
  skill({ slug: 'release-checklist', name: '发布检查清单', description: '按发布窗口逐项核对交付物与上线风险', source: 'project', skillId: 'psk-402-01' }),
  skill({ slug: 'meeting-notes', name: '会议纪要整理', description: '把录音纪要整理成决议与待办清单', icon: '📋', source: 'project', skillId: 'psk-402-02' }),
  skill({ slug: 'data-tidy', name: '数据整理', description: '将导出数据规整为标准表格', icon: 'https://fixture.polo.local/icons/data-tidy.png', source: 'space', spaceName: 'Apollo 项目空间' }),
]

/** default 的 2 条常用提示词（名字/描述互异，/发布 可筛出第一条）。 */
const DEFAULT_PROMPTS = [
  { id: 'a1b2c3d4-0001-4a01-9c01-000000000001', name: '发布检查', description: '一键生成发布通告草稿' },
  { id: 'a1b2c3d4-0002-4a02-9c02-000000000002', name: '周报助手', description: '汇总本周进展生成周报' },
]

/** many：10 技能 + 8 提示词（列表超 440 高 → 内部滚动；↑↓ 走到末条）。 */
const MANY_SKILLS: ProjectCallableSkill[] = [
  skill({ slug: 'many-release', name: '发布检查清单', description: '按发布窗口逐项核对交付物与上线风险', source: 'project', skillId: 'psk-many-01' }),
  skill({ slug: 'many-search', name: '检索专家', description: '在项目资料库中精确定位资料来源', icon: '🔍', source: 'project', skillId: 'psk-many-02' }),
  skill({ slug: 'many-risk', name: '风险扫描', description: '扫描里程碑与依赖给出风险清单', source: 'project', skillId: 'psk-many-03' }),
  skill({ slug: 'many-review', name: '评审助手', description: '按评审单逐条核对变更点', source: 'project', skillId: 'psk-many-04' }),
  skill({ slug: 'many-test', name: '测试巡检', description: '生成回归用例并标注覆盖缺口', source: 'project', skillId: 'psk-many-05' }),
  skill({ slug: 'many-deploy', name: '部署护卫', description: '核对部署窗口与回滚预案', source: 'project', skillId: 'psk-many-06' }),
  skill({ slug: 'many-doc', name: '文档校对', description: '校对交付文档的格式与引用', icon: '📄', source: 'project', skillId: 'psk-many-07' }),
  skill({ slug: 'many-chart', name: '图表生成', description: '把数据快照绘制成趋势图', icon: 'https://fixture.polo.local/icons/chart.png', source: 'project', skillId: 'psk-many-08' }),
  skill({ slug: 'many-tidy', name: '数据整理', description: '将导出数据规整为标准表格', source: 'space', spaceName: 'Apollo 项目空间' }),
  skill({ slug: 'many-polish', name: '文案润色', description: '润色对外公告的措辞与语气', source: 'space', spaceName: 'Apollo 项目空间' }),
]

const MANY_PROMPT_NAMES = ['发布检查', '晨会简报', '迭代周报', '风险速记', '评审开场', '测试准入', '部署通告', '复盘模板']
const MANY_PROMPTS = MANY_PROMPT_NAMES.map((name, i) => ({
  id: `b2c3d4e5-00${String(i + 1).padStart(2, '0')}-4b${String(i + 1).padStart(2, '0')}-9d${String(i + 1).padStart(2, '0')}-0000000000${String(i + 1).padStart(2, '0')}`,
  name,
  description: `${name}：按模板一键生成标准段落`,
}))

/** 各数据集的技能列表（fail 由编排侧 reject，不经过这里）。 */
export function skillsForDataset(dataset: DirectoryDataset): ProjectCallableSkill[] {
  switch (dataset) {
    case 'noskills':
      return []
    case 'many':
      return MANY_SKILLS
    case 'fail':
      return DEFAULT_SKILLS
    case 'noprompts':
    case 'default':
    default:
      return DEFAULT_SKILLS
  }
}

/** 各数据集的常用提示词列表（契约 r1 行形状；body/checksum 等按契约补齐）。 */
export function promptsForDataset(dataset: DirectoryDataset) {
  const rows = dataset === 'many' ? MANY_PROMPTS : dataset === 'noskills' || dataset === 'default' ? DEFAULT_PROMPTS : []
  return rows.map((p, i) => ({
    id: p.id,
    projectId: PROJECT_ID,
    name: p.name,
    description: p.description,
    body: `# ${p.name}\n\n${p.description}\n\n（POO-402 e2e 夹具正文，第 ${i + 1} 条。）`,
    checksum: ('c'.repeat(31) + String((i % 10))).padEnd(64, '0').slice(0, 64),
    version: 1,
    createdByAccountId: 'c3d4e5f6-a001-4c01-ad01-000000000001',
    createdAt: iso('2026-11-20T10:00:00+08:00'),
    updatedAt: iso('2026-12-01T15:30:00+08:00'),
    canDirectEdit: true,
    canDelete: true,
    pendingProposalCount: 0,
  }))
}

/** pprompt:list 的契约应答（PROJECT_PROMPTS_CONTRACT_VERSION = 1，手抄常量）。 */
export function promptsListResponse(dataset: DirectoryDataset) {
  return {
    contractVersion: 1 as const,
    projectId: PROJECT_ID,
    revision: ('d'.repeat(63) + '1').slice(0, 64),
    canReview: true,
    prompts: promptsForDataset(dataset),
  }
}

/* ── 会话夹具（承载 composer 的项目会话 + 非项目对照会话）─────────────────── */

const userMsg = (id: string, content: string, at: string): FixtureMessage => ({
  id,
  role: 'user',
  content,
  timestamp: Date.parse(at),
})
const assistantMsg = (id: string, content: string, at: string): FixtureMessage => ({
  id,
  role: 'assistant',
  content,
  timestamp: Date.parse(at),
})

const projectMessages: FixtureMessage[] = [
  userMsg('m-p402-1', 'P402Q1：把本周交付物整理成验收清单，标注风险项。', '2026-12-10T10:00:00+08:00'),
  assistantMsg('m-p402-2', '验收清单已生成：\n\n1. 扁平面板几何（等宽/贴沿/对齐）。\n2. 三组平铺顺序（添加 → 技能 → 常用提示词）。\n3. 键盘契约（↑↓ 跨组、Enter 选中、Esc 关闭）。\n\n风险项：最小窗口下列表高度收紧需复核。', '2026-12-10T10:00:40+08:00'),
]

const projectSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PROJECT,
  workspaceId: WORKSPACE_ID,
  workspaceName: 'Apollo 项目空间',
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: 'POO-402 扁平面板验收',
  preview: 'P402Q1：把本周交付物整理成验收清单，标注风险项。',
  createdAt: Date.parse('2026-12-10T09:30:00+08:00'),
  lastMessageAt: Date.parse('2026-12-10T10:00:40+08:00'),
  lastUsedAt: Date.parse('2026-12-10T10:00:40+08:00'),
  isProcessing: false,
  messages: projectMessages,
  messageCount: projectMessages.length,
  isFlagged: false,
}

const personalSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PERSONAL,
  workspaceId: WORKSPACE_ID,
  workspaceName: 'Apollo 项目空间',
  accountId: ACCOUNT_ID,
  name: '个人笔记 · 周报',
  preview: '帮我起草本周周报。',
  createdAt: Date.parse('2026-12-10T08:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-10T08:05:00+08:00'),
  lastUsedAt: Date.parse('2026-12-10T08:05:00+08:00'),
  isProcessing: false,
  messages: [
    userMsg('m-p402-p1', '帮我起草本周周报，重点是面板验收的收尾。', '2026-12-10T08:04:40+08:00'),
    assistantMsg('m-p402-p2', '好的，本周周报草稿如下：扁平面板 e2e 已跑完主链路，非项目输入面沿用现状行为。', '2026-12-10T08:05:00+08:00'),
  ],
  messageCount: 2,
  isFlagged: false,
}

export const projectSession = projectSessionFixture as unknown as Session
export const personalSession = personalSessionFixture as unknown as Session

export const sessionsById: Record<string, Session> = {
  [SESSION_PROJECT]: projectSession,
  [SESSION_PERSONAL]: personalSession,
}

/* ── 项目文件库（文件 tab 背后的 pc* 夹具，2 行即可）───────────────────────── */
export function initialCapabilities(): PcCapabilitiesResponse {
  return {
    featureEnabled: true,
    role: 'manager',
    canManage: true,
    canShare: true,
    library: { status: 'ready' },
    limits: { maxUploadBytes: 52_428_800, downloadUrlTtlSeconds: 60 },
    parsing: { searchable: ['md', 'txt', 'pdf'], storeOnly: ['png', 'jpg'], expectedParsingSeconds: 90 },
  }
}

export function initialAssets(): PcAssetDto[] {
  return [
    {
      id: 'as-p402-req',
      name: '验收清单-v2.md',
      tags: [{ id: 'acceptance', label: '验收清单', preset: true }],
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'file', note: 'PO 平台导出' },
      status: 'active',
      currentVersion: 2,
      revision: 4,
      pinned: true,
      pinnedAt: iso('2026-12-10T09:00:00+08:00'),
      createdAt: iso('2026-12-09T14:00:00+08:00'),
      updatedAt: iso('2026-12-10T09:00:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 2,
        sizeBytes: 12_211,
        mime: 'text/markdown',
        checksumSha256: 'a'.repeat(64),
        createdAt: iso('2026-12-10T09:00:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: iso('2026-12-10T09:10:00+08:00'),
        confirmedByUserId: CURRENT_USER_ID,
      },
    },
    {
      id: 'as-p402-meeting',
      name: '会议纪要-1210.md',
      tags: [{ id: 'meeting', label: '会议纪要', preset: true }],
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'session', note: 'POO-402 扁平面板验收' },
      status: 'active',
      currentVersion: 1,
      revision: 1,
      pinned: false,
      pinnedAt: null,
      createdAt: iso('2026-12-10T09:30:00+08:00'),
      updatedAt: iso('2026-12-10T09:30:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 4_120,
        mime: 'text/markdown',
        checksumSha256: 'b'.repeat(64),
        createdAt: iso('2026-12-10T09:30:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
  ]
}
