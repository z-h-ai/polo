/**
 * POO-392/393 tab-nav fixture data — adapted from poo368-sidebar-ux'
 * fixture-data (same DTO shapes; sessions seeded through the production
 * atoms before the shell mounts). Realistic Chinese project content:
 *
 * - a PROJECT-bound session (drives ChatPage's 文件 tab: ProjectFileLibrary,
 *   members entry, the project surface — the PTB scenarios' workbench),
 * - a PLAIN session (non-project regression face),
 * - a PROCESSING project session (PTB-07: Esc with a sub-view open must close
 *   the view WITHOUT interrupting the processing conversation),
 * - a small project file pool + fact entries so the pc store answers
 *   honestly (the file page and capabilities consumers).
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
export const SESSION_PROCESSING = 'sess-apollo-processing'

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
 * The project file pool. `confirmedAt` on the CURRENT version = fact source.
 */
export function initialAssets(): PcAssetDto[] {
  return [
    {
      id: 'as-392-req',
      name: '验收要点.docx',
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
        sizeBytes: 1_863_211,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        checksumSha256: 'a'.repeat(64),
        createdAt: iso('2026-12-12T10:10:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'indexed',
        confirmedAt: iso('2026-12-12T11:00:00+08:00'),
        confirmedByUserId: CURRENT_USER_ID,
      },
    },
    {
      id: 'as-392-notes',
      name: '周会纪要-1212.md',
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
        sizeBytes: 8_432,
        mime: 'text/markdown',
        checksumSha256: 'c'.repeat(64),
        createdAt: iso('2026-12-12T18:20:00+08:00'),
        createdById: CURRENT_USER_ID,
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
  const baseline = { id: 'fe-392-baseline', title: '页签口径', body: '设置是单例页签；⌘, 是 toggle；⌘1 落首页。', source: null, createdAt: iso('2026-12-13T11:30:00+08:00'), status: 'active' as const }
  const sourced = { id: 'fe-392-sourced', title: '需求基线摘要', body: '验收要点以需求文档 v3 的第 4 节为准：多端一致、离线可用、审计留痕。', source: { kind: 'asset', assetId: 'as-392-req', version: 3 } as const, createdAt: iso('2026-12-12T09:00:00+08:00'), status: 'active' as const }
  return [
    entryOf(baseline, [
      historyRow(baseline, 1, 'create', iso('2026-12-13T11:30:00+08:00')),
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
      id: 'm-392-1',
      role: 'user',
      content: '请整理本次验收的事实与结论。',
      timestamp: Date.parse('2026-12-13T18:01:00+08:00'),
    },
    {
      id: 'm-392-2',
      role: 'assistant',
      content: '本次验收的事实集中在三处：页签模型、快捷键归属与项目顶栏常驻。',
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
      id: 'm-392-p1',
      role: 'user',
      content: '帮我看看这个会话的普通路径。',
      timestamp: Date.parse('2026-12-13T19:01:00+08:00'),
    },
    {
      id: 'm-392-p2',
      role: 'assistant',
      content: '这是普通会话的回复。',
      timestamp: Date.parse('2026-12-13T19:02:00+08:00'),
    },
  ],
  messageCount: 2,
  isFlagged: false,
}

/** PTB-07: the processing project session — Esc with a sub-view open must
 * close the view WITHOUT hitting the interrupt wire (cancelProcessing). */
const processingSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_PROCESSING,
  workspaceId: WORKSPACE_ID,
  workspaceName: PROJECT_NAME,
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: '运行中的整理任务',
  preview: '正在整理项目事实……',
  createdAt: Date.parse('2026-12-13T21:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-13T21:10:00+08:00'),
  lastUsedAt: Date.parse('2026-12-13T21:10:00+08:00'),
  isProcessing: true,
  messages: [
    {
      id: 'm-392-x1',
      role: 'user',
      content: '把项目文档按主题整理一份清单。',
      timestamp: Date.parse('2026-12-13T21:01:00+08:00'),
    },
    {
      id: 'm-392-x2',
      role: 'assistant',
      content: '正在整理中……（夹具：保持 processing 面）',
      timestamp: Date.parse('2026-12-13T21:02:00+08:00'),
    },
  ],
  messageCount: 2,
  isFlagged: false,
}

export const projectSession = projectSessionFixture as unknown as Session
export const plainSession = plainSessionFixture as unknown as Session
export const processingSession = processingSessionFixture as unknown as Session

/** The SECOND project session (same project) — same-project session switches
 * keep working while the tab model carries the project. */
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
      id: 'm-392-s1',
      role: 'user',
      content: '第二会话的第一条消息。',
      timestamp: Date.parse('2026-12-13T20:01:00+08:00'),
    },
    {
      id: 'm-392-s2',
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
  [SESSION_PROCESSING]: processingSession,
}
