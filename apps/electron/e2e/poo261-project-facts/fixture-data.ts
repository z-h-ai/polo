/**
 * POO-261 experience-review fixture data — the ONE source shared by the
 * renderer harness page (the session/messages seeded through the production
 * atoms) and the main-process fixture store (project assets + fact entries
 * served through the pc* IPC stubs). 配方照抄 poo196-project-context。
 *
 * Realistic Chinese project content: fact-source files (confirmed current
 * versions), plain files, a store-only (unsupported) row, a processing and a
 * failed row, a trashed file; fact entries with none/session/asset sources —
 * one pointing at a REPLACED file (→ sourceNotice "updated") and one at a
 * trashed file (→ "deleted"). NO tag or pin data anywhere (POO-261 C8).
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
export const ACCOUNT_ID = 'acct-lin-01'
export const CURRENT_USER_ID = 'u-lin-01'
export const PERSONAL_SPACE_ID = 'ps-personal-lin'
export const SESSION_FACTS = 'sess-apollo-facts'

const iso = (s: string) => s

/** The committed enterprise space the harness presents as active. */
export const productSpaceContextValue = {
  accountId: CURRENT_USER_ID,
  activeProductSpaceId: PRODUCT_SPACE_ID,
  activeProductSpace: {
    id: PRODUCT_SPACE_ID,
    kind: 'enterprise' as const,
    enterpriseId: 'ent-apollo-01',
    name: 'Apollo 项目空间',
    role: 'manager' as const,
    accessMode: 'active' as const,
    payer: { enterpriseId: 'ent-apollo-01', plan: 'enterprise' },
  },
  productSpaces: [
    {
      id: PRODUCT_SPACE_ID,
      kind: 'enterprise' as const,
      enterpriseId: 'ent-apollo-01',
      name: 'Apollo 项目空间',
      role: 'manager' as const,
      accessMode: 'active' as const,
      payer: { enterpriseId: 'ent-apollo-01', plan: 'enterprise' },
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
      enterpriseId: 'ent-apollo-01',
      name: 'Apollo 项目空间',
      role: 'manager' as const,
      accessMode: 'active' as const,
      payer: { enterpriseId: 'ent-apollo-01', plan: 'enterprise' },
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
  onRefreshProductSpaces: () => null,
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
 * (the row-end bookmark's solid state and the facts page's file items).
 */
export function initialAssets(): PcAssetDto[] {
  return [
    {
      id: 'as-facts-req',
      name: '验收要点.docx',
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: 'PO 平台导出' },
      status: 'active',
      currentVersion: 3,
      revision: 9,
      createdAt: iso('2026-11-20T14:00:00+08:00'),
      updatedAt: iso('2026-11-28T10:12:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 3,
        sizeBytes: 1_863_211,
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        checksumSha256: 'a'.repeat(64),
        createdAt: iso('2026-11-28T10:10:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'indexed',
        confirmedAt: iso('2026-11-29T09:00:00+08:00'),
        confirmedByUserId: CURRENT_USER_ID,
      },
    },
    {
      id: 'as-facts-design',
      name: '设计走查结论.fig',
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 2,
      revision: 5,
      createdAt: iso('2026-11-21T11:00:00+08:00'),
      updatedAt: iso('2026-11-30T16:40:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 2,
        sizeBytes: 24_115_904,
        mime: 'image/figma',
        checksumSha256: 'b'.repeat(64),
        createdAt: iso('2026-11-30T16:38:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-facts-meeting',
      name: '周会纪要-1130.md',
      uploaderUserId: CURRENT_USER_ID,
      uploaderDisplayName: '林奕',
      source: { kind: 'session', note: '第 44 周周会' },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-11-30T18:20:00+08:00'),
      updatedAt: iso('2026-11-30T18:20:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 8_432,
        mime: 'text/markdown',
        checksumSha256: 'c'.repeat(64),
        createdAt: iso('2026-11-30T18:20:00+08:00'),
        createdById: CURRENT_USER_ID,
        processing: 'indexed',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-facts-api',
      name: 'API 接口文档.md',
      uploaderUserId: 'u-zhao-03',
      uploaderDisplayName: '赵倩',
      source: { kind: 'file', note: null },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-12-01T08:55:00+08:00'),
      updatedAt: iso('2026-12-01T08:55:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 41_192,
        mime: 'text/markdown',
        checksumSha256: 'd'.repeat(64),
        createdAt: iso('2026-12-01T08:55:00+08:00'),
        createdById: 'u-zhao-03',
        processing: 'processing',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-facts-brand',
      name: '品牌规范-v1.pdf',
      uploaderUserId: 'u-chen-02',
      uploaderDisplayName: '陈晓',
      source: { kind: 'file', note: '设计组共享' },
      status: 'active',
      currentVersion: 1,
      revision: 2,
      createdAt: iso('2026-11-10T09:00:00+08:00'),
      updatedAt: iso('2026-11-10T09:00:00+08:00'),
      trashedAt: null,
      trashExpiresAt: null,
      deletedById: null,
      current: {
        version: 1,
        sizeBytes: 8_912_800,
        mime: 'application/pdf',
        checksumSha256: 'f'.repeat(64),
        createdAt: iso('2026-11-10T09:00:00+08:00'),
        createdById: 'u-chen-02',
        processing: 'unsupported',
        confirmedAt: null,
        confirmedByUserId: null,
      },
    },
    {
      id: 'as-facts-old-spec',
      name: '旧版规格说明-2025.pdf',
      uploaderUserId: 'u-zhao-03',
      uploaderDisplayName: '赵倩',
      source: { kind: 'file', note: null },
      status: 'trashed',
      currentVersion: 1,
      revision: 3,
      createdAt: iso('2026-06-01T10:00:00+08:00'),
      updatedAt: iso('2026-11-27T14:02:00+08:00'),
      trashedAt: iso('2026-11-27T14:02:00+08:00'),
      trashExpiresAt: iso('2026-12-27T14:02:00+08:00'),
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
    // POO-215 U6: the two-tier upload expectation (format tokens are stable
    // ids; display names come from the client i18n).
    parsing: {
      searchable: ['md', 'txt', 'docx', 'pdf'],
      storeOnly: ['fig', 'psd', 'zip'],
      expectedParsingSeconds: 30,
    },
  }
}

/* ── fact entries ──────────────────────────────────────────────────────────
 * The entry family fixtures. Each carries its history rows (the versions
 * channel answers them newest-first) and a `preTrashStatus` for restores. */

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

const historyRow = (entry: { id: string; title: string; body: string; source: PcEntryDto['source'] }, version: number, kind: FixtureEntryHistoryItem['kind'], createdAt: string, restoredFromVersion: number | null = null): FixtureEntryHistoryItem => ({
  version,
  kind,
  title: entry.title,
  bodyPreview: entry.body.slice(0, 200),
  source: entry.source,
  restoredFromVersion,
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
  // sourceNotice is DERIVED at read time by the fixture store (D7) — never a
  // stored state.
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
  archivedAt: entry.status === 'archived' ? iso('2026-12-01T09:00:00+08:00') : null,
  archivedById: entry.status === 'archived' ? CURRENT_USER_ID : null,
  archivedByName: entry.status === 'archived' ? '林奕' : null,
  trashedAt: entry.status === 'trashed' ? iso('2026-12-02T15:00:00+08:00') : null,
  trashExpiresAt: entry.status === 'trashed' ? iso('2027-01-01T15:00:00+08:00') : null,
  deletedById: entry.status === 'trashed' ? CURRENT_USER_ID : null,
  deletedByName: entry.status === 'trashed' ? '林奕' : null,
  preTrashStatus: 'active',
  history,
})

/**
 * Seed entries (the main process derives sourceNotice / sorting on serve):
 * - fe-acceptance: no source (手记) — plain active entry.
 * - fe-conclusion: session source — the distill card's provenance shape.
 * - fe-source-updated: asset source at v2, but as-facts-req is at v3 →
 *   READ-time "updated" (PF-09 hover).
 * - fe-source-deleted: asset source pointing at the TRASHED file →
 *   READ-time "deleted".
 * - fe-archived-note: archived (已归档视图).
 * - fe-trashed-note: trashed (回收站视图).
 */
export function initialEntries(): FixtureEntry[] {
  const acceptance = { id: 'fe-acceptance', title: '验收以三分区一致性为准', body: '文件、事实两个分区与消息分区的切换行为在宽窄两档窗口下都要一致；事实页的分段筛选与右端视图切换是本次走查的固定路径。', source: null, createdAt: iso('2026-11-30T10:00:00+08:00'), status: 'active' as const }
  const conclusion = { id: 'fe-conclusion', title: '周会对齐的三条结论', body: '一、事实沉淀改条目模型；二、文件版本回退通过重新上传完成；三、项目文件夹由服务端派生路径。', source: { kind: 'session', title: '第 44 周周会' } as const, createdAt: iso('2026-11-30T18:30:00+08:00'), status: 'active' as const }
  const sourceUpdated = { id: 'fe-source-updated', title: '需求文档基线摘要', body: '验收要点以需求文档 v2.3 的第 4 节为准：多端一致、离线可用、审计留痕。', source: { kind: 'asset', assetId: 'as-facts-req', version: 2 } as const, createdAt: iso('2026-11-26T09:00:00+08:00'), status: 'active' as const }
  const sourceDeleted = { id: 'fe-source-deleted', title: '旧规格迁移备注', body: '旧版规格说明已由 2025 版替代，迁移期间保留此备注以便追溯。', source: { kind: 'asset', assetId: 'as-facts-old-spec', version: 1 } as const, createdAt: iso('2026-11-25T09:00:00+08:00'), status: 'active' as const }
  const archivedNote = { id: 'fe-archived-note', title: '已归档：历史验收口径', body: '2025 年的验收口径，仅作历史参照，不再作为当前依据。', source: null, createdAt: iso('2026-11-01T09:00:00+08:00'), status: 'archived' as const }
  const trashedNote = { id: 'fe-trashed-note', title: '已删除：重复的结论条目', body: '与周会对齐的三条结论重复，已移入回收站。', source: null, createdAt: iso('2026-11-20T09:00:00+08:00'), status: 'trashed' as const }
  return [
    entryOf(sourceUpdated, [
      historyRow(sourceUpdated, 1, 'create', iso('2026-11-26T09:00:00+08:00')),
    ]),
    entryOf(sourceDeleted, [
      historyRow(sourceDeleted, 1, 'create', iso('2026-11-25T09:00:00+08:00')),
    ]),
    entryOf(conclusion, [
      historyRow(conclusion, 1, 'create', iso('2026-11-30T18:30:00+08:00')),
      historyRow(conclusion, 2, 'edit', iso('2026-11-30T19:10:00+08:00')),
    ]),
    entryOf(acceptance, [
      historyRow(acceptance, 1, 'create', iso('2026-11-30T10:00:00+08:00')),
    ]),
    entryOf(archivedNote, [
      historyRow(archivedNote, 1, 'create', iso('2026-11-01T09:00:00+08:00')),
    ]),
    entryOf(trashedNote, [
      historyRow(trashedNote, 1, 'create', iso('2026-11-20T09:00:00+08:00')),
    ]),
  ]
}

export type { FixtureEntry, FixtureEntryHistoryItem }

/* ── the project session ─────────────────────────────────────────────────── */

/** PC_REFS_V1 trailing lines (D12): the two tools' completed results each
 * carry one; `read` is the fuller provenance and wins the merge. */
const REFS_SEARCH_LINE = `PC_REFS_V1 {"items":[{"kind":"asset","id":"as-facts-req","version":3,"name":"验收要点.docx","layer":"fact","via":"search"},{"kind":"entry","id":"fe-acceptance","version":1,"name":"验收以三分区一致性为准","layer":"fact","via":"search"}]}`
const REFS_READ_LINE = `PC_REFS_V1 {"items":[{"kind":"asset","id":"as-facts-brand","version":1,"name":"品牌规范-v1.pdf","layer":"material","via":"read"},{"kind":"asset","id":"as-facts-req","version":3,"name":"验收要点.docx","layer":"fact","via":"read"}]}`

/** PC_DISTILL_SUGGESTIONS_V1 envelope (D11): two suggestions the card lists
 * with everything pre-checked. */
const DISTILL_ENVELOPE = JSON.stringify({
  marker: 'PC_DISTILL_SUGGESTIONS_V1',
  suggestions: [
    { id: 'ds-1', title: '沉淀：灰度发布的三条门槛', body: '崩溃率低于 0.1%、核心路径全绿、数据回滚脚本就绪。' },
    { id: 'ds-2', title: '沉淀：验收环境约定', body: '验收一律在隔离环境执行，测试库用后即清。' },
  ],
})

/** The project session under test: project-bound (projectId — ChatPage's
 * project-surface gate), with a transcript that drives the distillation card
 * (PF-10) and the 「参考了」 row (PF-14). */
const factsSessionFixture: FixtureSession & { messages: FixtureMessage[] } = {
  id: SESSION_FACTS,
  workspaceId: WORKSPACE_ID,
  workspaceName: 'Apollo 项目空间',
  productSpaceId: PRODUCT_SPACE_ID,
  projectId: PROJECT_ID,
  accountId: ACCOUNT_ID,
  name: 'Polo 2.5 验收对齐',
  preview: '请整理本次验收的事实与结论。',
  createdAt: Date.parse('2026-12-01T18:00:00+08:00'),
  lastMessageAt: Date.parse('2026-12-01T18:30:00+08:00'),
  lastUsedAt: Date.parse('2026-12-01T18:30:00+08:00'),
  isProcessing: false,
  messages: [
    {
      id: 'm-facts-1',
      role: 'user',
      content: '请整理本次验收的事实与结论。',
      timestamp: Date.parse('2026-12-01T18:01:00+08:00'),
    },
    {
      id: 'm-facts-tool-search',
      role: 'tool',
      content: '［事实｜文件 v3］验收要点.docx｜多端一致、离线可用、审计留痕。\n［事实｜条目］验收以三分区一致性为准｜文件、事实两个分区与消息分区……',
      toolName: 'project_context_search',
      toolUseId: 'tu-search-1',
      toolInput: { query: '验收要点', scope: 'facts', limit: 5 },
      toolResult: '［事实｜文件 v3］验收要点.docx｜多端一致、离线可用、审计留痕。\n［事实｜条目］验收以三分区一致性为准｜文件、事实两个分区与消息分区……\n' + REFS_SEARCH_LINE,
      toolStatus: 'completed',
      timestamp: Date.parse('2026-12-01T18:01:20+08:00'),
      requestId: 'req-facts-search',
    },
    {
      id: 'm-facts-tool-read',
      role: 'tool',
      content: '《品牌规范-v1.pdf》第 2 节：色板与字号的唯一来源……\n' + REFS_READ_LINE,
      toolName: 'project_context_read',
      toolUseId: 'tu-read-1',
      toolInput: { assetId: 'as-facts-brand' },
      toolResult: '《品牌规范-v1.pdf》第 2 节：色板与字号的唯一来源……\n' + REFS_READ_LINE,
      toolStatus: 'completed',
      timestamp: Date.parse('2026-12-01T18:01:40+08:00'),
      requestId: 'req-facts-read',
    },
    {
      id: 'm-facts-tool-suggest',
      role: 'tool',
      content: DISTILL_ENVELOPE,
      toolName: 'project_context_suggest',
      toolUseId: 'tu-suggest-1',
      toolInput: { entries: [{ title: '沉淀：灰度发布的三条门槛', body: '崩溃率低于 0.1%、核心路径全绿、数据回滚脚本就绪。' }, { title: '沉淀：验收环境约定', body: '验收一律在隔离环境执行，测试库用后即清。' }] },
      toolResult: DISTILL_ENVELOPE,
      toolStatus: 'completed',
      timestamp: Date.parse('2026-12-01T18:02:00+08:00'),
      requestId: 'req-facts-suggest',
    },
    {
      id: 'm-facts-2',
      role: 'assistant',
      content: '本次验收的事实集中在三处：分区一致性、版本回退约定与项目文件夹路径派生。相关依据已列在「参考了」里，两条建议已给出沉淀草稿。',
      timestamp: Date.parse('2026-12-01T18:03:00+08:00'),
    },
  ],
  messageCount: 5,
  isFlagged: false,
}

export const factsSession = factsSessionFixture as unknown as Session

export const sessionsById: Record<string, Session> = {
  [SESSION_FACTS]: factsSession,
}
