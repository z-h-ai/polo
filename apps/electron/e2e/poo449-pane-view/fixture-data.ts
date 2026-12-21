/**
 * POO-449 pane-view fixture data — adapted from poo368-sidebar-ux's
 * fixture-data (itself poo261-project-facts' shapes; sessions seeded through
 * the production atoms before the shell mounts). Synthetic 星野科技-style
 * project content only — no real user data:
 *
 * - a PROJECT-bound session (drives ChatPage's 文件 tab: ProjectFileLibrary,
 *   members entry, the project surface) and a PLAIN session (non-project
 *   right-pane behavior);
 * - the file pool mirrors the committed POO-449 fixtures (markdown / code /
 *   pptx / pdf) so library rows and file tabs read REAL files; the legacy
 *   office fixtures (.doc/.xls/.ppt) are laid into the workspace for the
 *   later conversion scenarios but are intentionally NOT previewable rows;
 * - fact-source files (confirmedAt on the current version), a processing
 *   row, a trashed file; fact entries with/without sources.
 * NO tag or pin data anywhere (POO-261 C8 discipline; main re-attaches the
 * frozen constants when SERVING).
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

/**
 * The project file pool. `confirmedAt` on the CURRENT version = fact source
 * (the row-end 「事实源」 badge + the factsource-only query hit).
 */
export function initialAssets(): PcAssetDto[] {
  return [
    {
      id: 'as-449-notes',
      name: '大纲笔记.md',
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: 'PO 平台导出' },
      status: 'active',
      currentVersion: 3,
      revision: 9,
      createdAt: iso('2026-11-20T14:00:00+08:00'),
      updatedAt: iso('2026-12-12T10:12:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 3,
        sizeBytes: 2_113,
        mime: 'text/markdown',
        checksumSha256: 'a'.repeat(64),
        createdAt: iso('2026-12-12T10:10:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'indexed',
        confirmedAt: iso('2026-12-12T11:00:00+08:00'),
        confirmedByUserId: CURRENT_USER_ID,
      },
    },
    {
      id: 'as-449-code',
      name: '示例代码.ts',
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 2,
      revision: 5,
      createdAt: iso('2026-12-10T11:00:00+08:00'),
      updatedAt: iso('2026-12-11T16:40:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 2,
        sizeBytes: 2_601,
        mime: 'text/x-typescript',
        checksumSha256: 'b'.repeat(64),
        createdAt: iso('2026-12-11T16:38:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-449-deck',
      name: '预算汇报-12页.pptx',
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'session', note: '第 50 周周会' },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-12T18:20:00+08:00'),
      updatedAt: iso('2026-12-12T18:20:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 30_000,
        mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        checksumSha256: 'c'.repeat(64),
        createdAt: iso('2026-12-12T18:20:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-449-toc',
      name: '指南-带目录.pdf',
      uploaderUserId: 'u-zhao-03',
      uploaderDisplayName: '赵倩',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-13T08:55:00+08:00'),
      updatedAt: iso('2026-12-13T08:55:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 5_000,
        mime: 'application/pdf',
        checksumSha256: 'd'.repeat(64),
        createdAt: iso('2026-12-13T08:55:00+08:00'),
        createdById: 'u-zhao-03',
        processing: 'processing',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-368-old',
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

/* ── fact entries ────────────────────────────────────────────────────────── */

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
  const mutex = { id: 'fe-368-mutex', title: '互斥口径：详情列与右栏', body: '宽屏下事实详情列与右侧栏永不同时可见；以最近一次动作为准，同帧切换。详情列以任何方式关闭后右栏自动恢复。', source: null, createdAt: iso('2026-12-13T10:00:00+08:00'), status: 'active' as const }
  const baseline = { id: 'fe-368-baseline', title: 'SX-08 筛选口径', body: '类型筛选为全部/文件/事实；「仅看事实源」开=factsource 查询、关=回原 kind。', source: { kind: 'session', title: '第 50 周周会' } as const, createdAt: iso('2026-12-13T11:30:00+08:00'), status: 'active' as const }
  const sourced = { id: 'fe-368-sourced', title: '需求基线摘要', body: '验收要点以需求文档 v3 的第 4 节为准：多端一致、离线可用、审计留痕。', source: { kind: 'asset', assetId: 'as-368-req', version: 3 } as const, createdAt: iso('2026-12-12T09:00:00+08:00'), status: 'active' as const }
  return [
    entryOf(baseline, [
      historyRow(baseline, 1, 'create', iso('2026-12-13T11:30:00+08:00')),
    ]),
    entryOf(mutex, [
      historyRow(mutex, 1, 'create', iso('2026-12-13T10:00:00+08:00')),
    ]),
    entryOf(sourced, [
      historyRow(sourced, 1, 'create', iso('2026-12-12T09:00:00+08:00')),
    ]),
  ]
}

export type { FixtureEntry, FixtureEntryHistoryItem }

/* ── sessions ────────────────────────────────────────────────────────────── */

const projectSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PROJECT,
  workspaceId: WORKSPACE_ID,
  workspaceName: PROJECT_NAME,
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: 'Apollo 主项目对齐',
  preview: '请整理本次验收的事实与结论。',
  createdAt: Date.parse('2026-12-13T18:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-13T18:30:00+08:00'),
  lastUsedAt: Date.parse('2026-12-13T18:30:00+08:00'),
  isProcessing: false,
  messages: [
    {
      id: 'm-368-1',
      role: 'user',
      content: '请整理本次验收的事实与结论。',
      timestamp: Date.parse('2026-12-13T18:01:00+08:00'),
    },
    {
      id: 'm-368-2',
      role: 'assistant',
      content: '本次验收的事实集中在三处：分区一致性、版本回退约定与项目文件夹路径派生。',
      timestamp: Date.parse('2026-12-13T18:03:00+08:00'),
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
  createdAt: Date.parse('2026-12-13T19:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-13T19:10:00+08:00'),
  lastUsedAt: Date.parse('2026-12-13T19:10:00+08:00'),
  isProcessing: false,
  messages: [
    {
      id: 'm-368-p1',
      role: 'user',
      content: '帮我看看这个会话的普通路径。',
      timestamp: Date.parse('2026-12-13T19:01:00+08:00'),
    },
    {
      id: 'm-368-p2',
      role: 'assistant',
      content: '这是普通会话的回复。',
      timestamp: Date.parse('2026-12-13T19:02:00+08:00'),
    },
  ],
  messageCount: 2,
  isFlagged: false,
}

export const projectSession = projectSessionFixture as unknown as Session
export const plainSession = plainSessionFixture as unknown as Session

/** The SECOND project session (same project) — SX-17's 同项目切会话 A→B. */
const secondProjectSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PROJECT_2,
  workspaceId: WORKSPACE_ID,
  workspaceName: PROJECT_NAME,
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: 'Apollo 项目第二会话',
  preview: '同项目的另一条会话。',
  createdAt: Date.parse('2026-12-13T20:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-13T20:10:00+08:00'),
  lastUsedAt: Date.parse('2026-12-13T20:10:00+08:00'),
  isProcessing: false,
  messages: [
    {
      id: 'm-368-s1',
      role: 'user',
      content: '第二会话的第一条消息。',
      timestamp: Date.parse('2026-12-13T20:01:00+08:00'),
    },
    {
      id: 'm-368-s2',
      role: 'assistant',
      content: '第二会话的回复。',
      timestamp: Date.parse('2026-12-13T20:02:00+08:00'),
    },
  ],
  messageCount: 2,
  isFlagged: false,
}

export const secondProjectSession = secondProjectSessionFixture as unknown as Session

export const sessionsById: Record<string, Session> = {
  [SESSION_PROJECT]: projectSession,
  [SESSION_PROJECT_2]: secondProjectSession,
  [SESSION_PLAIN]: plainSession,
}
