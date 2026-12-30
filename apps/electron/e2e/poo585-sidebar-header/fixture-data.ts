/**
 * POO-585 U12 harness fixture data — adapted from poo449-pane-view's fixture-data
 * (itself poo261-project-facts' shapes; sessions seeded through the production
 * atoms before the shell mounts). Synthetic 星野科技-style content only — no
 * real user data.
 *
 * POO-585 U12 additions vs poo450:
 * - the file pool mirrors THIS harness's fixtures (pdf/png/markdown/code/json/docx/pptx)
 *   so file tabs read REAL files;
 * - a PLAN-MODE project session (`planMode: true` overlay, PUI-05) — SBH-HOLD-28
 *   reads the gate exactly like production (sessionMetaMap → planMode → the
 *   editor's plan-mode card).
 */
import type { Message, Session } from '../../src/shared/types'
import type {
  PcAssetDto,
  PcCapabilitiesResponse,
  PcEntryDto,
} from '@polo-ai/shared/protocol'

/** Fixture sessions/messages carry runtime extras the production types omit
 * (per-message tool fields the ChatDisplay reads). The intersection keeps
 * real-field checking while allowing the extras — the boundary the cast
 * documents is deliberate. */
type FixtureSession = Session & Record<string, unknown>
type FixtureMessage = Message & Record<string, unknown>

export const WORKSPACE_ID = 'ws-apollo'
export const PRODUCT_SPACE_ID = 'ps-apollo'
export const PROJECT_ID = 'prj-apollo-main'
export const PROJECT_NAME = 'Apollo 项目空间'
export const ACCOUNT_ID = 'acct-lin-01'
export const CURRENT_USER_ID = 'u-lin-01'
export const PERSONAL_SPACE_ID = 'ps-personal-lin'
export const SESSION_PROJECT = 'sess-apollo-main'
export const SESSION_PROJECT_2 = 'sess-apollo-second'
export const SESSION_PLAIN = 'sess-apollo-plain'
/** SBH-HOLD-28: the SAME project, planned (safe) mode — sends go out, no writes. */
export const SESSION_PLAN_MODE = 'sess-apollo-plan'

const iso = (s: string) => s

/** The committed enterprise space the harness presents as active. */
export const productSpaceContextValue = {
  accountId: CURRENT_USER_ID,
  activeProductSpaceId: PRODUCT_SPACE_ID,
  activeProductSpace: {
    id: PRODUCT_SPACE_ID,
    kind: 'enterprise' as const,
    enterpriseId: 'ent-apollo-01',
    name: PROJECT_NAME,
    role: 'manager' as const,
    accessMode: 'active' as const,
    payer: { enterpriseId: 'ent-apollo-01', plan: 'enterprise' },
  },
  productSpaces: [
    {
      id: PRODUCT_SPACE_ID,
      kind: 'enterprise' as const,
      enterpriseId: 'ent-apollo-01',
      name: PROJECT_NAME,
      role: 'manager' as const,
      accessMode: 'active' as const,
      payer: { enterpriseId: 'ent-apollo-01', plan: 'enterprise' },
    },
  ],
  allProductSpaces: [
    {
      id: PRODUCT_SPACE_ID,
      kind: 'enterprise' as const,
      enterpriseId: 'ent-apollo-01',
      name: PROJECT_NAME,
      role: 'manager' as const,
      accessMode: 'active' as const,
      payer: { enterpriseId: 'ent-apollo-01', plan: 'enterprise' },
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

/** The project file pool. `confirmedAt` on the CURRENT version = fact source
 * (kept for ChatPage's 文件 tab parity with poo449). The names mirror the
 * workspace fixture files byte-for-byte so pcFetchProjectFile serves the REAL
 * committed fixtures (the POO-585 evidence needs real pdf/pptx/docx content
 * on the project-tab path too). */
export function initialAssets(): PcAssetDto[] {
  return [
    {
      id: 'as-585-notes',
      name: '发布笔记.md',
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: 'PO 平台导出' },
      status: 'active',
      currentVersion: 3,
      revision: 9,
      createdAt: iso('2026-12-14T14:00:00+08:00'),
      updatedAt: iso('2026-12-16T10:12:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 3,
        sizeBytes: 1_204,
        mime: 'text/markdown',
        checksumSha256: 'a'.repeat(64),
        createdAt: iso('2026-12-16T10:10:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'indexed',
        confirmedAt: iso('2026-12-16T11:00:00+08:00'),
        confirmedByUserId: CURRENT_USER_ID,
      },
    },
    {
      id: 'as-585-toc',
      name: '产品指南-带目录.pdf',
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'session', note: '第 51 周周会' },
      status: 'active',
      currentVersion: 2,
      revision: 4,
      createdAt: iso('2026-12-16T18:20:00+08:00'),
      updatedAt: iso('2026-12-16T18:20:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 2,
        sizeBytes: 8_344,
        mime: 'application/pdf',
        checksumSha256: 'c'.repeat(64),
        createdAt: iso('2026-12-16T18:20:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-585-deck',
      name: '季度汇报-12页.pptx',
      uploaderUserId: 'u-zhao-03',
      uploaderDisplayName: '赵倩',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-17T08:55:00+08:00'),
      updatedAt: iso('2026-12-17T08:55:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 18_320,
        mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        checksumSha256: 'd'.repeat(64),
        createdAt: iso('2026-12-17T08:55:00+08:00'),
        createdById: 'u-zhao-03',
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-585-photo',
      name: 'sample-photo.png',
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-17T09:00:00+08:00'),
      updatedAt: iso('2026-12-17T09:00:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 4_096,
        mime: 'image/png',
        checksumSha256: 'e'.repeat(64),
        createdAt: iso('2026-12-17T09:00:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-585-docx',
      name: '规格说明.docx',
      uploaderUserId: 'u-zhao-03',
      uploaderDisplayName: '赵倩',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-17T09:30:00+08:00'),
      updatedAt: iso('2026-12-17T09:30:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 39_225,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        checksumSha256: 'f'.repeat(64),
        createdAt: iso('2026-12-17T09:30:00+08:00'),
        createdById: 'u-zhao-03',
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-585-zip',
      name: '打包产物.zip',
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-17T10:10:00+08:00'),
      updatedAt: iso('2026-12-17T10:10:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 64,
        mime: 'application/zip',
        checksumSha256: '1'.repeat(64),
        createdAt: iso('2026-12-17T10:10:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'unsupported',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-585-code-ts',
      name: '示例代码.ts',
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: 'PO 平台导出' },
      status: 'trashed',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-15T08:00:00+08:00'),
      updatedAt: iso('2026-12-18T09:00:00+08:00'),
      trashedAt: iso('2026-12-18T09:00:00+08:00'),
      trashExpiresAt: iso('2027-01-17T09:00:00+08:00'),
      deletedById: CURRENT_USER_ID,
      current: {
        version: 1,
        sizeBytes: 1_120,
        mime: 'text/typescript',
        checksumSha256: '5'.repeat(64),
        createdAt: iso('2026-12-15T08:00:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'indexed',
        confirmedAt: iso('2026-12-15T08:05:00+08:00'),
        confirmedByUserId: CURRENT_USER_ID,
      },
    },
    {
      id: 'as-585-config-json',
      name: '配置样例.json',
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: 'PO 平台导出' },
      status: 'trashed',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-15T09:00:00+08:00'),
      updatedAt: iso('2026-12-18T10:00:00+08:00'),
      trashedAt: iso('2026-12-18T10:00:00+08:00'),
      trashExpiresAt: iso('2027-01-17T10:00:00+08:00'),
      deletedById: CURRENT_USER_ID,
      current: {
        version: 1,
        sizeBytes: 580,
        mime: 'application/json',
        checksumSha256: '4'.repeat(64),
        createdAt: iso('2026-12-15T09:00:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'indexed',
        confirmedAt: iso('2026-12-15T09:05:00+08:00'),
        confirmedByUserId: CURRENT_USER_ID,
      },
    },
    {
      id: 'as-585-old',
      name: '旧版规格说明-2025.pdf',
      uploaderUserId: 'u-zhao-03',
      uploaderDisplayName: '赵倩',
      source: { kind: 'file', note: null },
      status: 'trashed',
      currentVersion: 1,
      revision: 3,
      createdAt: iso('2026-06-01T10:00:00+08:00'),
      updatedAt: iso('2026-12-10T14:02:00+08:00'),
      trashedAt: iso('2026-12-10T14:02:00+08:00'),
      trashExpiresAt: iso('2027-01-09T14:02:00+08:00'),
      deletedById: CURRENT_USER_ID,
      current: {
        version: 1,
        sizeBytes: 2_041_000,
        mime: 'application/pdf',
        checksumSha256: '2'.repeat(64),
        createdAt: iso('2026-06-01T10:00:00+08:00'),
        createdById: 'u-zhao-03',
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
  ]
}

export function initialCapabilities(): PcCapabilitiesResponse {
  return {
    featureEnabled: true,
    role: 'manager',
    canManage: true,
    canShare: true,
    library: { status: 'ready' },
    limits: { maxUploadBytes: 52_428_800, downloadUrlTtlSeconds: 60 },
    parsing: {
      searchable: ['md', 'txt', 'docx', 'pdf'],
      storeOnly: ['fig', 'psd', 'zip'],
      expectedParsingSeconds: 30,
    },
  }
}

/* ── fact entries (ChatPage's 文件/事实 parity — kept minimal) ───────────── */

interface FixtureEntryHistoryItem {
  version: number
  kind: 'create' | 'edit' | 'restore'
  title: string
  bodyPreview: string
  source: PcEntryDto['source']
  restoredFromVersion: number | null
  createdById: string
  createdByName: string | null
  createdAt: string
}
type FixtureEntry = PcEntryDto & {
  history: FixtureEntryHistoryItem[]
  preTrashStatus: 'active' | 'archived'
}

const historyRow = (entry: { id: string; title: string; body: string; source: PcEntryDto['source'] }, version: number, kind: FixtureEntryHistoryItem['kind'], createdAt: string): FixtureEntryHistoryItem => ({
  version,
  kind,
  title: entry.title,
  bodyPreview: entry.body.slice(0, 200),
  source: entry.source,
  restoredFromVersion: null,
  createdById: CURRENT_USER_ID,
  createdByName: '林奕',
  createdAt,
})

const entryOf = (
  entry: { id: string; title: string; body: string; source: PcEntryDto['source']; createdAt: string; status: PcEntryDto['status'] },
  history: FixtureEntryHistoryItem[],
): FixtureEntry => ({
  id: entry.id,
  title: entry.title,
  bodyPreview: entry.body.slice(0, 200),
  source: entry.source,
  sourceNotice: null,
  status: entry.status,
  revision: history.length + 1,
  version: history.length,
  body: entry.body,
  createdById: CURRENT_USER_ID,
  createdByName: '林奕',
  createdAt: entry.createdAt,
  lastEditedById: CURRENT_USER_ID,
  lastEditedByName: '林奕',
  lastEditedAt: history[history.length - 1]?.createdAt ?? entry.createdAt,
  archivedAt: null,
  archivedById: null,
  archivedByName: null,
  trashedAt: null,
  trashExpiresAt: null,
  deletedById: null,
  deletedByName: null,
  preTrashStatus: 'active',
  history,
})

export function initialEntries(): FixtureEntry[] {
  const baseline = { id: 'fe-585-baseline', title: '编辑器验收口径', body: 'UEE 场景以注入式断言收口；Electron 实跑归验收。', source: { kind: 'session', title: '第 51 周周会' } as const, createdAt: iso('2026-12-17T11:30:00+08:00'), status: 'active' as const }
  return [
    entryOf(baseline, [
      historyRow(baseline, 1, 'create', iso('2026-12-17T11:30:00+08:00')),
    ]),
  ]
}

export type { FixtureEntry, FixtureEntryHistoryItem }

/* ── sessions ───────────────────────────────────────────────────────────── */

const projectSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PROJECT,
  workspaceId: WORKSPACE_ID,
  workspaceName: PROJECT_NAME,
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: 'Apollo 主项目对齐',
  preview: '请按纪要把三处结论改掉。',
  createdAt: Date.parse('2026-12-17T18:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-17T18:30:00+08:00'),
  lastUsedAt: Date.parse('2026-12-17T18:30:00+08:00'),
  isProcessing: false,
  messages: [
    {
      id: 'm-450-1',
      role: 'user',
      content: '请按纪要把三处结论改掉。',
      timestamp: Date.parse('2026-12-17T18:01:00+08:00'),
    },
    {
      id: 'm-450-2',
      role: 'assistant',
      content: '好的，我会在文件里逐处替换并给你对照。',
      timestamp: Date.parse('2026-12-17T18:03:00+08:00'),
    },
  ],
  messageCount: 2,
  isFlagged: false,
}

const plainSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PLAIN,
  workspaceId: WORKSPACE_ID,
  workspaceName: PROJECT_NAME,
  accountId: ACCOUNT_ID,
  name: '独立小会话',
  preview: '普通会话，无项目绑定。',
  createdAt: Date.parse('2026-12-17T19:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-17T19:10:00+08:00'),
  lastUsedAt: Date.parse('2026-12-17T19:10:00+08:00'),
  isProcessing: false,
  messages: [
    {
      id: 'm-450-p1',
      role: 'user',
      content: '帮我看看这个会话的普通路径。',
      timestamp: Date.parse('2026-12-17T19:01:00+08:00'),
    },
    {
      id: 'm-450-p2',
      role: 'assistant',
      content: '这是普通会话的回复。',
      timestamp: Date.parse('2026-12-17T19:02:00+08:00'),
    },
  ],
  messageCount: 2,
  isFlagged: false,
}

const secondProjectSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PROJECT_2,
  workspaceId: WORKSPACE_ID,
  workspaceName: PROJECT_NAME,
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: 'Apollo 项目第二会话',
  preview: '同项目的另一条会话。',
  createdAt: Date.parse('2026-12-17T20:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-17T20:10:00+08:00'),
  lastUsedAt: Date.parse('2026-12-17T20:10:00+08:00'),
  isProcessing: false,
  messages: [
    {
      id: 'm-450-s1',
      role: 'user',
      content: '第二会话的第一条消息。',
      timestamp: Date.parse('2026-12-17T20:01:00+08:00'),
    },
    {
      id: 'm-450-s2',
      role: 'assistant',
      content: '第二会话的回复。',
      timestamp: Date.parse('2026-12-17T20:02:00+08:00'),
    },
  ],
  messageCount: 2,
  isFlagged: false,
}

/** SBH-HOLD-28: the plan-mode session — production reads the read-only gate off
 * the session's planMode OVERLAY (PUI-05: no longer a permission-mode
 * spelling; the retired 'safe' base mode is gone). */
const planModeSessionFixture: FixtureSession & { messages: FixtureMessage[]; permissionMode: string; planMode: boolean } = {
  id: SESSION_PLAN_MODE,
  workspaceId: WORKSPACE_ID,
  workspaceName: PROJECT_NAME,
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  permissionMode: 'ask',
  planMode: true,
  name: 'Apollo 计划模式会话',
  preview: '计划模式：助手只给方案。',
  createdAt: Date.parse('2026-12-17T21:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-17T21:10:00+08:00'),
  lastUsedAt: Date.parse('2026-12-17T21:10:00+08:00'),
  isProcessing: false,
  messages: [
    {
      id: 'm-450-plan-1',
      role: 'user',
      content: '先出个修改方案，不要动文件。',
      timestamp: Date.parse('2026-12-17T21:01:00+08:00'),
    },
    {
      id: 'm-450-plan-2',
      role: 'assistant',
      content: '好的，这是方案，文件保持不变。',
      timestamp: Date.parse('2026-12-17T21:02:00+08:00'),
    },
  ],
  messageCount: 2,
  isFlagged: false,
}

export const projectSession = projectSessionFixture as unknown as Session
export const plainSession = plainSessionFixture as unknown as Session
export const secondProjectSession = secondProjectSessionFixture as unknown as Session
export const planModeSession = planModeSessionFixture as unknown as Session

export const sessionsById: Record<string, Session> = {
  [SESSION_PROJECT]: projectSession,
  [SESSION_PROJECT_2]: secondProjectSession,
  [SESSION_PLAIN]: plainSession,
  [SESSION_PLAN_MODE]: planModeSession,
}
