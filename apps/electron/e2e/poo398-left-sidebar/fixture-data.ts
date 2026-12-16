/**
 * POO-398 left-sidebar evidence harness fixture data. Copied from the
 * poo221-chat-layout harness (same split as poo196: the ONE source shared by
 * the renderer host page — sessions seeded through the production atoms — and
 * the main-process fixture store served through the pc / pm IPC stubs).
 * Realistic Chinese enterprise-project content, multi-turn transcripts.
 *
 * POO-398 addition: `browserAreaFixtureInfo()` — the conversation browser
 * AREA record the fixture preload answers over `browserArea.list` so the
 * right pane mounts as a foldable browser AREA (LSB-03's fold+toast premise:
 * a pure file-preview slot never arms the fold).
 */
import type { Message, Session } from '../../src/shared/types'
import type { BrowserAreaInfo } from '../../src/shared/types'
import type {
  ListProjectSkillsResponse,
  PcAssetDto,
  PcCapabilitiesResponse,
  PmProductSpacesListR3Response,
  ProjectSkillGetLocalStateResult,
} from '@polo-ai/shared/protocol'
import type { EnterpriseId, ProductSpaceId } from '@polo-ai/shared/product-spaces'

/** Fixture sessions/messages carry runtime extras the production types omit
 * (per-message projectAssetRefs snapshot chips). Same deliberate boundary
 * cast as poo196. */
type FixtureSession = Session & Record<string, unknown>
type FixtureMessage = Message & Record<string, unknown>

export const WORKSPACE_ID = 'ws-apollo'
export const PRODUCT_SPACE_ID = 'ps-apollo'
export const ACCOUNT_ID = 'acct-lin-01'
export const CURRENT_USER_ID = 'u-lin-01'
export const PERSONAL_SPACE_ID = 'ps-personal-lin'
export const ENTERPRISE_ID = 'ent-apollo-01'

/** The enterprise project the evidence session belongs to. The project TAB
 * (POO-205) hosts the assistant surface, and the session's immutable
 * `projectId` binding is what makes ChatPage show the project tabs. */
export const PROJECT_ID = 'prj-apollo-platform'
export const PROJECT_ID_B = 'prj-apollo-docs'
export const PROJECT_ID_C = 'prj-apollo-brand'

export const SESSION_PROJECT = 'sess-p221-prj-main'
export const SESSION_PERSONAL = 'sess-p221-personal'

/** POO-398: the fixture conversation's browser AREA (LSB-03/04/11 premise).
 * One open web tab, not collapsed, in the sidebar — `browserArea.list` answers
 * with this while the orchestrator has the area fixture ARMED (a pure
 * file-preview right pane, the LSB-04 chain premise, keeps the area disarmed).
 * The fold step of the yield chain flips `collapsed` through the fixture
 * `browserArea.setCollapsed` answer + onStateChanged broadcast. */
export function browserAreaFixtureInfo(collapsed = false): BrowserAreaInfo {
  return {
    workspaceId: WORKSPACE_ID,
    remoteWorkspaceId: null,
    sessionId: SESSION_PROJECT,
    tabs: [
      {
        id: 'tab-poo398-web-spec',
        kind: 'web',
        role: 'user',
        title: 'Apollo 设计规范站',
        url: 'https://design.example.polo/spec',
      },
    ],
    activeTabId: 'tab-poo398-web-spec',
    collapsed,
    recentlyClosed: [],
    popout: null,
  }
}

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
export const projectTabB = { ...projectMainTab, projectId: PROJECT_ID_B, name: 'Apollo 文档治理', purpose: '文档分类、归档与权限治理专项。' }
export const projectTabC = { ...projectMainTab, projectId: PROJECT_ID_C, name: 'Apollo 品牌焕新', purpose: '品牌视觉与官网改版。' }

/** POO-240 U5: the id of the default project the first-entry ensure flow
 * reports as `created` (fixture-side twin of the product's default project). */
export const DEFAULT_PROJECT_ID = 'prj-apollo-default'

/** POO-240 U5: the `created` ProjectSummary the fixture ensure answers with —
 * enterprise DTO shape (same shape as the listProjectsResponse rows); the
 * display name is the RENDERER-SUPPLIED UI-language default (zh-Hans:
 * 「默认项目」, from the ensure input), echoed back like the service would,
 * not a fixture constant. */
export function defaultProjectSummary(name: string, atIso: string) {
  return {
    id: DEFAULT_PROJECT_ID,
    organizationEnterpriseId: ENTERPRISE_ID,
    organizationProductSpaceId: PRODUCT_SPACE_ID,
    name,
    createdByAccountId: ACCOUNT_ID,
    createdAt: atIso,
    updatedAt: atIso,
    myRole: 'manager' as const,
    memberCount: 1,
  }
}

/** The directory read behind pmListProjects (contract poo205-contract-r1).
 * All three projects answer so the three-tabs strip stays consistent.
 * POO-240 U5: `onlyMain` answers the single-project directory the
 * 企业老成员 (existing member) first-entry scenario expects. */
export function listProjectsResponse(options?: { onlyMain?: boolean }) {
  const rows = options?.onlyMain
    ? [{ project: projectMainTab, memberCount: 6 }]
    : [
        { project: projectMainTab, memberCount: 6 },
        { project: projectTabB, memberCount: 4 },
        { project: projectTabC, memberCount: 3 },
      ]
  const summaries = rows.map(({ project, memberCount }) => ({
    id: project.projectId,
    organizationEnterpriseId: project.organizationEnterpriseId,
    organizationProductSpaceId: project.organizationProductSpaceId,
    name: project.name,
    purpose: project.purpose,
    createdByAccountId: ACCOUNT_ID,
    createdAt: iso('2026-09-02T14:00:00+08:00'),
    updatedAt: iso('2026-10-31T09:30:00+08:00'),
    myRole: project.myRole,
    memberCount,
  }))
  return {
    contractVersion: 'poo205-contract-r1',
    organizationEnterpriseId: ENTERPRISE_ID,
    projects: summaries,
  }
}

const userMsg = (id: string, content: string, at: string, refs?: unknown[]): FixtureMessage => ({
  id,
  role: 'user',
  content,
  timestamp: Date.parse(at),
  ...(refs ? { projectAssetRefs: refs } : {}),
})
const assistantMsg = (id: string, content: string, at: string): FixtureMessage => ({
  id,
  role: 'assistant',
  content,
  timestamp: Date.parse(at),
})

/** ≥6 轮 user/assistant 交替；每条助手消息 ≥8 行正文；第 4 轮带代码块。
 * 用户消息各自带唯一前缀（P221Q<N>：），截图凭据探针据此定位第一条用户消息。 */
const projectMessages: FixtureMessage[] = [
  userMsg('m-p221-1', 'P221Q1：请基于需求文档 v2.3 和 1030 会议纪要，梳理本次迭代（11 月窗口）的验收范围与优先级。', '2026-10-30T18:25:00+08:00', [
    { assetId: 'as-p221-req', version: 3, name: '需求文档 v2.3.docx', status: 'ok', snippet: '验收范围以 P0/P1 分级，P2 项进入观察名单。' },
    { assetId: 'as-p221-meeting', version: 1, name: '会议纪要-1030.md', status: 'stale', snippet: null },
  ]),
  assistantMsg('m-p221-2', '根据需求文档 v2.3 与 1030 会议纪要，本次迭代验收范围建议收敛在四个方向：\n\n1. 会话工作区布局：默认三列（导航 / 会话列表 / 会话内容）在 1024–1440 宽度区间的可达性。\n2. 会话列表：新开窗口、置顶、搜索三条主路径的可达性均不降级。\n3. 消息阅读区：长对话滚动、代码块横向滚动与复制按钮可用。\n4. 输入区：工具栏、草稿、附件在窄窗口下不换行错位。\n\n优先级上，P0 是「会话内容列 ≥560px 且消息视口高度占比 ≥70%」，P1 是会话列表的浮层形态，P2 是专注模式的动效统一。以上每一条我都会在验收清单里给出对应的检查窗口尺寸，先从 1024×768 开始过。', '2026-10-30T18:25:31+08:00'),
  userMsg('m-p221-3', 'P221Q2：窄窗口（1024 宽）下会话列表和消息区目前是怎么分配宽度的？有没有已知的挤压问题？', '2026-10-30T18:31:00+08:00'),
  assistantMsg('m-p221-4', '当前 1024 宽度下的分配与已知问题如下：\n\n1. 三列宽度比例是 20 : 32 : 48，消息区到手约 480px，低于 560px 的可读下限。\n2. 右侧文件预览或 canvas 打开时，消息区再被切走约 45%，最窄会到 260px，横向滚动明显。\n3. 代码块在窄容器里不出横向滚动条，而是把整条消息撑高，阅读动线被打断。\n4. 顶部 Tab 行 + 会话头 + 成员徽章行合计吃掉约 150px 垂直空间，长对话一屏只能看到 5–6 行正文。\n\n建议的验收口径：在 1024×768 关闭右栏后，消息视口高度占比应不低于 70%；代码块必须横向滚动而不是撑高。这两条我会写进回归清单。', '2026-10-30T18:31:40+08:00'),
  userMsg('m-p221-5', 'P221Q3：把会话列表改成可固定为常驻列的方案，状态机怎么设计？给我一版伪代码。', '2026-10-31T09:02:00+08:00'),
  assistantMsg('m-p221-6', '可固定会话列的状态机伪代码如下（与现有 sidebarVisible 偏好解耦）：\n\n```\ntype SessionListMode = "overlay" | "pinned" | "hidden"\n\nfunction applySessionList(width: number, pinned: boolean, userHidden: boolean): SessionListMode {\n  // 1. 用户显式隐藏优先级最高，任何宽度都不自动唤出\n  if (userHidden) return "hidden"\n  // 2. 用户固定为列时，宽度足够即常驻\n  if (pinned && width >= 1024) return "pinned"\n  // 3. 其余宽度落在浮层形态，Esc 或点击外部关闭\n  return "overlay"\n}\n```\n\n要点：\n1. pinned 是用户意图，userHidden 是覆盖，两者分开持久化。\n2. 浮层态关闭必须同时支持 Esc 与点击外部，且两者都不落盘。\n3. 常驻态切换要用同一个 300ms 位移动画，避免布局跳变。\n\n这版伪代码可以直接作为 POO-221 验收的参照实现。', '2026-10-31T09:03:20+08:00'),
  userMsg('m-p221-7', 'P221Q4：专注模式的退出路径现在有几种？Esc 需要吗？', '2026-10-31T09:10:00+08:00'),
  assistantMsg('m-p221-8', '专注模式当前的进入/退出路径盘点：\n\n1. 进入：会话头「专注模式」按钮（chat-focus-toggle）与 ⌘.，两处共用 view.toggleFocusMode。\n2. 退出：同一按钮的再次点击（aria-pressed 回到 false）；顶部视图控件里的同名开关。\n3. Esc：目前只挂在消息中断的双击 Esc 语义上，不退出专注模式——这是本次改动要补齐的点之一。\n4. 切换标签或切走会话不隐式退出，专注态跟人（窗口偏好）不跟会话。\n\n验收时以按钮 aria-pressed 为准，Esc 路径由 POO-221 的改动补上后再纳入回归。', '2026-10-31T09:10:50+08:00'),
  userMsg('m-p221-9', 'P221Q5：最后帮我把以上结论整理成一段可以直接贴进评审记录的摘要。', '2026-10-31T09:20:00+08:00'),
  assistantMsg('m-p221-10', '评审记录摘要（POO-221 前置盘点）：\n\n1. 现状：1024×768 下消息视口高度占比 63%，会话内容列最窄 480px，右栏打开后进一步压缩到 260px。\n2. 目标：同视口消息视口高度占比 ≥70%，会话内容列 ≥560px；1440×900 不得回退。\n3. 改动面：会话列表浮层/常驻两形态、专注模式 Esc 退出、非项目会话隐藏文件/置顶入口。\n4. 证据方式：同一 harness 在改动前（550066619）与改动后各跑一遍三视口矩阵，逐状态截图并量测。\n\n以上与需求文档 v2.3 的 P0/P1 分级一致，无遗漏项。', '2026-10-31T09:21:10+08:00'),
]

/** The evidence session: enterprise PROJECT scope (projectId + productSpaceId),
 * 5 轮问答 10 条消息。 */
const projectSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PROJECT,
  workspaceId: WORKSPACE_ID,
  workspaceName: 'Apollo 项目空间',
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: 'POO-221 布局盘点',
  preview: 'P221Q5：最后帮我把以上结论整理成一段可以直接贴进评审记录的摘要。',
  createdAt: Date.parse('2026-10-30T18:00:00+08:00'),
  lastMessageAt: Date.parse('2026-10-31T09:21:10+08:00'),
  lastUsedAt: Date.parse('2026-10-31T09:21:10+08:00'),
  isProcessing: false,
  messages: projectMessages,
  messageCount: projectMessages.length,
  isFlagged: false,
}

/** The non-project (personal-scope) session — 对照：不出现文件/置顶钮。 */
const personalSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PERSONAL,
  workspaceId: WORKSPACE_ID,
  workspaceName: 'Apollo 项目空间',
  accountId: ACCOUNT_ID,
  name: '个人笔记 · 周报',
  preview: '帮我起草本周周报。',
  createdAt: Date.parse('2026-10-31T08:00:00+08:00'),
  lastMessageAt: Date.parse('2026-10-31T08:05:00+08:00'),
  lastUsedAt: Date.parse('2026-10-31T08:05:00+08:00'),
  isProcessing: false,
  messages: [
    userMsg('m-p221-p1', '帮我起草本周周报，重点是会话工作区布局的收尾。', '2026-10-31T08:04:40+08:00'),
    assistantMsg('m-p221-p2', '好的，本周周报草稿如下：完成会话列表浮层与常驻两形态的状态机设计评审，输出伪代码一版；窄窗口消息区宽度问题已建立基线量测，待 POO-221 改动后复测。', '2026-10-31T08:05:00+08:00'),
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

/* ── 项目文件库（文件 tab 背后的 pc* 夹具，4 行多状态）────────────────── */
export function initialCapabilities(): PcCapabilitiesResponse {
  return {
    featureEnabled: true,
    role: 'manager',
    canManage: true,
    canShare: true,
    library: { status: 'ready' },
    limits: { maxUploadBytes: 52_428_800, downloadUrlTtlSeconds: 60 },
    // POO-215 U6 poo215-contract-r1 addition (the generated contract keeps it
    // required; the client tolerates older admins via the compat projection).
    parsing: { searchable: ['md', 'txt', 'pdf'], storeOnly: ['png', 'jpg'], expectedParsingSeconds: 90 },
  }
}

/* ── POO-269 U8-F: contract-typed stub answers for post-POO-221 mount reads ─
 * POO-253 v2 gave AppShell a mount-time project-skills refresh
 * (pskillList + pskillGetLocalState — AppShell.tsx refreshProjectSkills) and
 * the U14 identity bar reads pmListProductSpacesR3 (HomePage.tsx) on mount.
 * This harness's preload table predates those channels, so startup hit
 * "TypeError: window.electronAPI.pskillList is not a function" — NOT fatal
 * by itself (AppShell catches it and only console.errors it); the harness
 * actually aborts later at the mount readiness probe, which still requires
 * `app-topbar` that POO-249's frameless project tabs no longer render
 * (pre-existing drift, the baseline aborts the same way). Removing the
 * TypeError still matters: it keeps the mount reads on their success paths
 * with zero console errors. The builders below carry their contract return
 * types (type-only imports — esbuild erases them), which pin the envelope
 * structure; checking them is a MANUAL scoped strict tsc
 * (`/tmp/poo269-u8f/tsconfig-harness.json` — needs typeRoots), not wired
 * into any package script or CI, and run as-is it exits 2 on three
 * pre-existing baseline drift sites. The rest of the pskill
 * family is never reached by the capture matrix and rides the preload's
 * neutralMethods (`{}`). The preload inlines the answers because the
 * main-side fixture handlers are outside this fix's scope and their
 * `default` answer (`{}`) would be shape-wrong for these envelopes. */

/** 手抄自 packages/shared/src/admin/client-enterprise-contract.ts 的
 * CLIENT_ENTERPRISE_CONTRACT_VERSION（本夹具不引产品值）；改契约时同步。 */
export const CLIENT_ENTERPRISE_CONTRACT_VERSION = 'poo196-client-enterprise-r3'

/** The R3 envelope's ids are the contract's branded opaque ids, while the
 * fixture's page-level ids above predate that contract and are plain
 * literals. These adapters mirror the schema's own boundary transform
 * (`opaqueIdSchema` in product-spaces/ids.ts) for literals authored to the
 * same non-blank rules — type bookkeeping only, no runtime rewrite. */
const enterpriseSpaceId = PRODUCT_SPACE_ID as ProductSpaceId
const personalSpaceId = PERSONAL_SPACE_ID as ProductSpaceId
const fixtureEnterpriseId = ENTERPRISE_ID as EnterpriseId

/** The enterpriseSummaries row keys on the SAME ids the `spaces` rows carry —
 * the fixture's page-level literals, which predate the client-enterprise
 * contract (so they are opaque literals, not UUIDs). That match is what its
 * consumer needs: HomePage.tsx keys the summaries by `productSpaceId` and
 * looks the current space up, so the U14 identity bar classifies the
 * committed enterprise space as `organization`. The harness preload answers
 * inline and never crosses zod, so the contract's UUID constraint and its
 * superRefine join are NOT exercised here. Migrating these ids to UUIDs is a
 * fixture-level decision that belongs to U8-E together with the page-level
 * ids — a pre-contract fixture debt, not part of this fix. */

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
 * space: the one-shot-migrated enterprise (organization kind) + the personal
 * space, so the U14 identity bar classifies the committed space from real
 * rows. The summary ids are the fixture's page-level literals (pre-contract —
 * the contract's UUID shape and superRefine join are not exercised by this
 * harness; see the block comment above). Payers carry the contract's
 * discriminated `kind` key (product-spaces/schemas.ts ProductSpacePayerSchema
 * — strict, no `plan` field). No fabricated member counts. */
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

export function initialAssets(): PcAssetDto[] {
  return [
    {
      id: 'as-p221-req',
      name: '需求文档 v2.3.docx',
      tags: [
        { id: 'requirement', label: '需求文档', preset: true },
        { id: 'stage', label: '阶段成果', preset: true },
      ],
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: 'PO 平台导出' },
      status: 'active',
      currentVersion: 3,
      revision: 9,
      pinned: true,
      pinnedAt: iso('2026-10-28T10:12:00+08:00'),
      createdAt: iso('2026-09-02T14:00:00+08:00'),
      updatedAt: iso('2026-10-28T10:12:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 3,
        sizeBytes: 1_863_211,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        checksumSha256: 'a'.repeat(64),
        createdAt: iso('2026-10-28T10:10:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'indexed',
        confirmedAt: iso('2026-10-29T09:00:00+08:00'),
        confirmedByUserId: CURRENT_USER_ID,
      },
    },
    {
      id: 'as-p221-meeting',
      name: '会议纪要-1030.md',
      tags: [{ id: 'meeting', label: '会议纪要', preset: true }],
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'session', note: 'POO-221 布局盘点' },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      pinned: false,
      pinnedAt: null,
      createdAt: iso('2026-10-30T18:20:00+08:00'),
      updatedAt: iso('2026-10-30T18:20:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 8_432,
        mime: 'text/markdown',
        checksumSha256: 'b'.repeat(64),
        createdAt: iso('2026-10-30T18:20:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-p221-design',
      name: '布局稿-1024.fig',
      tags: [{ id: 'design', label: '设计稿', preset: true }],
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 2,
      revision: 5,
      pinned: true,
      pinnedAt: iso('2026-10-30T16:40:00+08:00'),
      createdAt: iso('2026-09-20T11:00:00+08:00'),
      updatedAt: iso('2026-10-30T16:40:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 2,
        sizeBytes: 24_115_904,
        mime: 'image/figma',
        checksumSha256: 'c'.repeat(64),
        createdAt: iso('2026-10-30T16:38:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-p221-api',
      name: '会话列状态机伪代码.md',
      tags: [{ id: 'tech', label: '技术方案', preset: true }],
      uploaderUserId: 'u-zhao-03',
      uploaderDisplayName: '赵倩',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      pinned: false,
      pinnedAt: null,
      createdAt: iso('2026-10-31T08:55:00+08:00'),
      updatedAt: iso('2026-10-31T08:55:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 41_192,
        mime: 'text/markdown',
        checksumSha256: 'd'.repeat(64),
        createdAt: iso('2026-10-31T08:55:00+08:00'),
        createdById: 'u-zhao-03',
        processing: 'processing',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
  ]
}
