/**
 * Controlled fixtures for the source baseline.
 *
 * Scope: fixtures only drive UI presentation for components that normally
 * talk to the Electron main process. They replace BACKEND DATA, never the
 * components themselves — every rendered element comes from the real
 * renderer sources on this branch. Fixtures do not represent real backend
 * behavior and must not be read as API contracts.
 *
 * Typed against the real shared contracts (satisfies) so a drifted shape
 * fails typecheck instead of silently rendering blank; this directory is
 * covered by tools/source-baseline/tsconfig.json.
 */
import type { ProductSpaceContextValue } from '@/context/ProductSpaceContext'
import type { ProductSpaceSummary } from '@polo-ai/shared/product-spaces'
import type {
  MemberCircleSnapshot,
  MemberMembership,
  MemberCircleEntitlement,
} from '@polo-ai/shared/admin'
import type { LoadedSkill } from '@polo-ai/shared/skills/types'
import type {
  ProjectSkill,
  ProjectSkillEnablement,
  ProjectSkillLocalState,
} from '@polo-ai/shared/protocol'
import type { ProjectPrompt } from '@polo-ai/shared/protocol'
import { ProductSpaceCatalogEntrySchema, ProductSpaceSummarySchema } from '@polo-ai/shared/product-spaces'
import { mockSources } from '@/playground/mock-utils'
import {
  MOCK_LABELS,
  MOCK_MESSAGES,
  MOCK_SESSION_STATUSES,
  MOCK_SESSIONS,
  MOCK_SOURCES,
  MOCK_SKILLS,
  buildMockSession,
} from '@/playground/demos/mobile-webui/mock-mobile-data'

// Chat mock data rides the SAME playground registry protocol as the chat-*
// scenes (playground mock + baseline fixture); re-exported so scenes.tsx has
// a single fixture import surface.
export {
  MOCK_LABELS,
  MOCK_SESSION_STATUSES,
  MOCK_SESSIONS,
  MOCK_SOURCES,
  MOCK_SKILLS,
}

/**
 * Polo assistant (chat) sessions for the ChatDisplay conversation scenes.
 * The playground builder points sessions at the mobile demo workspace; the
 * baseline re-homes them on the playground workspace so the scene, the
 * NavigationProvider wrapper and the shell context all agree.
 */
export type BaselineAssistantSession = ReturnType<typeof buildMockSession>

export function baselineAssistantSession(options?: {
  streaming?: boolean
  isProcessing?: boolean
}): BaselineAssistantSession {
  const streaming = options?.streaming ?? false
  const messages = streaming
    ? [
      ...MOCK_MESSAGES.slice(0, -1),
      {
        ...MOCK_MESSAGES[MOCK_MESSAGES.length - 1],
        id: 'm-baseline-streaming',
        content: MOCK_MESSAGES[MOCK_MESSAGES.length - 1].content + '\n\n正在继续分析渲染管线…',
        isStreaming: true,
      },
    ]
    : MOCK_MESSAGES
  return {
    ...buildMockSession('baseline-assistant-session', {
      messages,
      isProcessing: options?.isProcessing ?? streaming,
    }),
    workspaceId: 'playground-workspace',
    workspaceName: 'Playground',
  }
}

/**
 * Session list fixture for the assistant session-navigation scene: the
 * playground set exercises flagged / unread / archived / status variety, so
 * the baseline shows the same real list rendering without inventing data.
 */
export const fixtureSessionMetas = MOCK_SESSIONS

// Parsed through the real shared schema — a drifted fixture fails loudly
// instead of masquerading as a valid personal space.
export const fixtureProductSpace: ProductSpaceSummary = ProductSpaceSummarySchema.parse({
  id: 'personal-space',
  kind: 'personal',
  name: '我的空间',
  accessMode: 'active',
  payer: { kind: 'account' },
})

export const productSpaceFixture: ProductSpaceContextValue = {
  accountId: 'baseline-account',
  membershipListVerified: true,
  activeProductSpaceId: 'personal-space',
  activeProductSpace: fixtureProductSpace,
  productSpaces: [fixtureProductSpace],
  allProductSpaces: [fixtureProductSpace],
  personalProductSpaceId: 'personal-space',
  productSpaceContextKey: '["product-space",1,"baseline-account","personal-space"]',
  contextVersion: 1,
  pendingSwitch: null,
  onSelectProductSpace: () => {},
  // POO-326 U3: the manual refresh channel is gone; only the silent
  // onRefreshProductSpacesIfStale remains (optional, omitted here).
  // POO-196: knownSpaces rides the switch transaction so a lagging context
  // list can't silently drop the entry (requestSwitch guard).
  onRequestSwitch: () => Promise.resolve(),
  onConfirmStopAndSwitch: () => {},
  onRetryFailedStops: () => {},
  onRetryTargetLoad: () => {},
  onCancelSwitch: () => {},
  onDismissTargetAccessLost: () => {},
  onStopSwitchExecution: () => {},
}

// ---------------------------------------------------------------------------
// Member circles — typed against the real shared contracts. Structure mirrors
// the isolated-test fixtures in
// apps/electron/src/renderer/components/circles/__tests__/CircleDetailPage.interaction.isolated.ts
// ---------------------------------------------------------------------------

function entitlementFixture(
  circleId: string,
  id: string,
  type: 'web_app' | 'skill',
  name: string,
): MemberCircleEntitlement {
  return {
    id,
    circleId,
    artifactId: `artifact-${id}`,
    sourceKind: 'active_distribution',
    sourceValidUntil: null,
    artifact: {
      id: `artifact-${id}`,
      type,
      slug: name,
      name,
      summary: '',
      status: 'published',
      currentStableVersionId: null,
    },
    artifactVersion: { id: `version-${id}`, version: '1.0.0', status: 'published', publishedAt: null },
  }
}

function circleSnapshotFixture(input: {
  circleId: string
  membershipId: string
  name: string
  purpose: string
  billingKind: 'free' | 'paid'
}): MemberCircleSnapshot {
  return {
    membershipId: input.membershipId,
    status: 'active',
    billingKind: input.billingKind,
    modeTransitionEndsAt: null,
    currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    joinSource: 'share_link',
    joinedAt: '2026-09-01T00:00:00.000Z',
    circle: {
      circleId: input.circleId,
      name: input.name,
      purpose: input.purpose,
      status: 'active',
      ownerUserId: '00000000-0000-4000-8000-000000000001',
    },
    entitlements: [
      entitlementFixture(input.circleId, `${input.circleId}-a1`, 'web_app', '增长打法手册'),
      entitlementFixture(input.circleId, `${input.circleId}-s1`, 'skill', '资料研究'),
    ],
  } satisfies MemberCircleSnapshot
}

function membershipFixture(input: {
  circleId: string
  membershipId: string
  name: string
  billingKind: 'free' | 'paid'
}): MemberMembership {
  return {
    membershipId: input.membershipId,
    status: 'active',
    billingKind: input.billingKind,
    modeTransitionEndsAt: null,
    currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    suspendedReason: null,
    joinedAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-15T00:00:00.000Z',
    paymentOrders: [],
    circle: {
      circleId: input.circleId,
      name: input.name,
      purpose: '',
      status: 'active',
      joinMode: input.billingKind === 'free' ? 'free' : 'paid',
      membershipPriceMinor: input.billingKind === 'free' ? null : 2500,
      membershipCurrency: input.billingKind === 'free' ? null : 'CNY',
      nextPeriodPriceMinor: null,
      nextPriceEffectiveAt: null,
    },
  } satisfies MemberMembership
}

export const fixtureCircleSnapshots: MemberCircleSnapshot[] = [
  circleSnapshotFixture({
    circleId: 'circle-baseline-monthly',
    membershipId: 'ms-monthly',
    name: '晨星增长圈',
    purpose: '每月更新的增长打法与应用',
    billingKind: 'paid',
  }),
  circleSnapshotFixture({
    circleId: 'circle-baseline-free',
    membershipId: 'ms-free',
    name: '入门指南圈',
    purpose: '免费入门内容与公开更新',
    billingKind: 'free',
  }),
]

const fixtureMemberships: MemberMembership[] = [
  membershipFixture({
    circleId: 'circle-baseline-monthly',
    membershipId: 'ms-monthly',
    name: '晨星增长圈',
    billingKind: 'paid',
  }),
  membershipFixture({
    circleId: 'circle-baseline-free',
    membershipId: 'ms-free',
    name: '入门指南圈',
    billingKind: 'free',
  }),
]

// ---------------------------------------------------------------------------
// Offline-safe icons: the playground mock sources carry external favicon URLs
// (google/s2) and the SourceAvatar fallback resolves gstatic URLs through the
// getLogoUrl IPC. A baseline artifact must render with ZERO external requests,
// so fixtures replace them with inline data-URI SVGs — same component paths,
// no network.
// ---------------------------------------------------------------------------

function inlineLetterIcon(letter: string, background: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="${background}"/><text x="16" y="21.5" font-family="system-ui,sans-serif" font-size="16" font-weight="600" fill="#ffffff" text-anchor="middle">${letter}</text></svg>`
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

const offlineSourceIcons: Record<string, string> = {
  'github-api': inlineLetterIcon('G', '#24292f'),
  'linear-api': inlineLetterIcon('L', '#5e6ad2'),
}

/**
 * The playground mockSources array is SHARED: the chat registry wrapper
 * imports and reads it directly (playground/registry/chat.tsx), bypassing
 * api.getSources — replacing only the IPC return value leaves the external
 * icon URLs in place. Mutate the imported fixture elements IN PLACE instead
 * (runtime fixture data only; production source files stay untouched).
 */
function installOfflineSourceIcons(): void {
  for (const source of mockSources) {
    const icon = offlineSourceIcons[source.config.slug]
    if (icon) source.config.icon = icon
  }
}

/** Patched onto window.electronAPI AFTER playground/mock-utils installs its mock. */
// ---------------------------------------------------------------------------
// ProductSpace skills dialog (管理技能) — catalog entries parsed through the
// real shared schema. Authorization (sources), personal enablement (enabled)
// and native preparation (getSkills → canonicalInstallation) stay separate,
// mirroring the real dialog's three distinct states.
// ---------------------------------------------------------------------------

type SkillCatalogEntry = Extract<ReturnType<typeof ProductSpaceCatalogEntrySchema.parse>, { kind: 'skill' }>

function fixtureSkillEntry(input: { entryId: string; instanceId: string; name: string; description: string; enabled: boolean; versionId: string; version: string }): SkillCatalogEntry {
  const parsed = ProductSpaceCatalogEntrySchema.parse({
    kind: 'skill',
    catalogEntryId: input.entryId,
    artifactInstanceId: input.instanceId,
    name: input.name,
    description: input.description,
    availability: 'available',
    version: { versionId: input.versionId, version: input.version },
    enabled: input.enabled,
    sources: [{ kind: 'creator_circle', circleId: 'circle-baseline-monthly', name: '晨星增长圈' }],
    permissions: [],
  })
  if (parsed.kind !== 'skill') throw new Error('fixture: expected a skill catalog entry')
  return parsed
}

export const fixtureSkillEntries = [
  fixtureSkillEntry({
    entryId: 'entry-skill-weekly-report',
    instanceId: 'instance-skill-weekly-report',
    name: '团队周报助手',
    description: '把本周会话与任务进展整理成结构化周报草稿。',
    enabled: true,
    versionId: 'artifact-version-weekly-2',
    version: '1.2.0',
  }),
  fixtureSkillEntry({
    entryId: 'entry-skill-data-clean',
    instanceId: 'instance-skill-data-clean',
    name: '数据清洗脚本',
    description: '按团队规范清洗与对齐导出的表格数据。',
    enabled: false,
    versionId: 'artifact-version-data-clean-1',
    version: '0.9.1',
  }),
]

// Authorization withdrawn for one entry: the dialog keeps the row visible and
// offers clearing the previous enablement choice instead of hiding history.
export const fixtureWithdrawnSkillEntries = [
  fixtureSkillEntry({
    entryId: 'entry-skill-retired',
    instanceId: 'instance-skill-retired',
    name: '旧版发布清单',
    description: '授权已结束的历史技能，保留供清理之前的启用状态。',
    enabled: true,
    versionId: 'artifact-version-retired-1',
    version: '1.0.0',
  }),
]

// One natively prepared skill (canonical source matches the fixture space and
// account) — the dialog shows "Current version prepared" for it; the other
// enabled entry stays unprepared so its download/update action is offered.
export const fixtureInstalledSkills: LoadedSkill[] = [
  {
    slug: 'team-weekly-report',
    metadata: { name: '团队周报助手', description: '把本周会话与任务进展整理成结构化周报草稿。' },
    content: '',
    path: '/Users/baseline/.polo-ai/skills/team-weekly-report',
    source: 'workspace',
    canonicalInstallation: {
      artifactId: 'artifact-weekly-report',
      slug: 'team-weekly-report',
      version: '1.2.0',
      archiveChecksum: 'sha256-baseline-checksum',
      contentDigest: 'sha256-baseline-content',
      installedAt: '2026-11-01T00:00:00.000Z',
      canonicalSource: {
        accountId: 'baseline-account',
        productSpaceId: 'personal-space',
        subjectKind: 'personal_artifact',
        subjectId: 'instance-skill-weekly-report',
        versionId: 'artifact-version-weekly-2',
      },
    },
  } satisfies LoadedSkill,
]

// ---------------------------------------------------------------------------
// POO-453 B3 U0 gate scenes — project skills / project prompts / circle
// support fixtures. Same protocol as everything above: real shared types,
// backend data only. Shapes mirror the isolated-test fixtures (makeSkill /
// makeEnablement in ProjectSkillsListPanel.isolated.ts, makePrompt in
// ProjectPromptsPage.isolated.ts).
// ---------------------------------------------------------------------------

export const fixtureProjectSkillsScope = {
  workspaceId: 'playground-workspace',
  productSpaceId: 'personal-space',
  projectId: 'prj_33333333-3333-4333-8333-333333333333',
}

function projectSkillFixture(input: {
  id: string
  slug: string
  name: string
  description: string
  icon: string
  source: ProjectSkill['source']
  version: number
  canDirectEdit: boolean
  pendingProposalCount: number
}): ProjectSkill {
  return {
    id: input.id,
    projectId: fixtureProjectSkillsScope.projectId,
    slug: input.slug,
    name: input.name,
    description: input.description,
    icon: input.icon,
    source: input.source,
    files: [{ path: 'SKILL.md', sizeBytes: 512, sha256: 'a'.repeat(64) }],
    checksum: `sha256:${'a'.repeat(64)}`,
    createdByAccountId: '22222222-2222-4222-8222-222222222222',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    version: input.version,
    versionCount: input.version,
    canDirectEdit: input.canDirectEdit,
    pendingProposalCount: input.pendingProposalCount,
  } satisfies ProjectSkill
}

export const fixtureProjectSkills: ProjectSkill[] = [
  // v4 with a dirty machine-local working copy — the「本地改动」dot (amber →
  // info token after U1) comes from THIS row.
  projectSkillFixture({
    id: '44444444-4444-4444-8444-444444444441',
    slug: 'sales-playbook',
    name: '销售话术助手',
    description: '用于整理区域客户沟通口径与常见异议应对。',
    icon: '⚡',
    source: 'chat',
    version: 4,
    canDirectEdit: true,
    pendingProposalCount: 0,
  }),
  // Clean synced copy — the「已保存」face.
  projectSkillFixture({
    id: '44444444-4444-4444-8444-444444444442',
    slug: 'weekly-report',
    name: '周报整理',
    description: '把本周会话与任务进展整理成结构化周报草稿。',
    icon: '📈',
    source: 'chat',
    version: 2,
    canDirectEdit: true,
    pendingProposalCount: 0,
  }),
  // Awaiting review — the 待审核 badge + proposal flow.
  projectSkillFixture({
    id: '44444444-4444-4444-8444-444444444443',
    slug: 'deploy-sop',
    name: '部署 SOP',
    description: '按团队规范生成部署检查单与回滚步骤。',
    icon: '🚀',
    source: 'import',
    version: 1,
    canDirectEdit: false,
    pendingProposalCount: 1,
  }),
]

export const fixtureProjectEnablements: ProjectSkillEnablement[] = [
  {
    accountId: '22222222-2222-4222-8222-222222222222',
    projectId: fixtureProjectSkillsScope.projectId,
    skillRefKind: 'project',
    skillRefId: fixtureProjectSkills[0].id,
    enabled: true,
    updatedAt: '2026-12-02T00:00:00.000Z',
  },
  {
    accountId: '22222222-2222-4222-8222-222222222222',
    projectId: fixtureProjectSkillsScope.projectId,
    skillRefKind: 'project',
    skillRefId: fixtureProjectSkills[1].id,
    enabled: true,
    updatedAt: '2026-12-03T00:00:00.000Z',
  },
  {
    accountId: '22222222-2222-4222-8222-222222222222',
    projectId: fixtureProjectSkillsScope.projectId,
    skillRefKind: 'project',
    skillRefId: fixtureProjectSkills[2].id,
    enabled: false,
    updatedAt: '2026-12-04T00:00:00.000Z',
  },
]

/** Row 0 dirty (本地改动 dot), row 1 clean synced (已保存 face). */
export const fixtureProjectSkillLocalStates: Record<string, ProjectSkillLocalState> = {
  [fixtureProjectSkills[0].id]: {
    slug: fixtureProjectSkills[0].slug,
    skillId: fixtureProjectSkills[0].id,
    path: '/Users/baseline/.polo-ai/skills/working-copies/sales-playbook',
    baseVersion: 4,
    dirty: true,
    pending: null,
    serverHasNewerVersion: false,
    localError: null,
    localErrorCode: null,
  },
  [fixtureProjectSkills[1].id]: {
    slug: fixtureProjectSkills[1].slug,
    skillId: fixtureProjectSkills[1].id,
    path: '/Users/baseline/.polo-ai/skills/working-copies/weekly-report',
    baseVersion: 2,
    dirty: false,
    pending: null,
    serverHasNewerVersion: false,
    localError: null,
    localErrorCode: null,
  },
}

export const fixtureSpaceSkills = [
  {
    slug: 'circle-growth-playbook',
    name: '增长打法手册',
    description: '晨星增长圈分发：每月更新的增长实验清单。',
    icon: '🌱',
  },
]

export const fixtureSystemSkill = {
  slug: 'team-weekly-report',
  name: '团队周报助手',
  description: '随客户端内置：把会话整理成周报草稿。',
  icon: '📊',
}

export const fixtureProjectPrompts: ProjectPrompt[] = [
  {
    id: '55555555-5555-4555-8555-555555555551',
    projectId: fixtureProjectSkillsScope.projectId,
    name: '周报开头',
    description: '生成周报的固定开头段。',
    body: '请根据本周会话记录，整理一段不超过三句的进展概述，突出已完成的里程碑。',
    checksum: `sha256:${'b'.repeat(64)}`,
    version: 3,
    createdByAccountId: '22222222-2222-4222-8222-222222222222',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    canDirectEdit: true,
    canDelete: true,
    pendingProposalCount: 0,
  },
  {
    id: '55555555-5555-4555-8555-555555555552',
    projectId: fixtureProjectSkillsScope.projectId,
    name: '客户回访话术',
    description: '客户回访邮件的开场白模板。',
    body: '你好，上周我们完成了你提到的调整，想约十五分钟回访确认效果。',
    checksum: `sha256:${'c'.repeat(64)}`,
    version: 1,
    createdByAccountId: '66666666-6666-4666-8666-666666666666',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    canDirectEdit: false,
    canDelete: false,
    pendingProposalCount: 1,
  },
]

export const fixtureCircleSupportTarget = {
  kind: 'circle' as const,
  circleId: 'circle-baseline-monthly',
  orderId: null,
  circleName: '晨星增长圈',
  issueSummary: '内容分区提示 upstream_pending（契约缺口 G4），需要人工核对更新状态。',
}

export function installBaselineApiFixtures(api: Record<string, unknown>) {
  // Must run before any component reads the shared mockSources array.
  installOfflineSourceIcons()
  // Auto-update / themes / tool icons — static "no update, stock themes" state.
  api.getUpdateInfo = () => Promise.resolve({
    available: false,
    currentVersion: '0.0.0-baseline',
    latestVersion: null,
    downloadState: 'idle',
    downloadProgress: 0,
  })
  api.checkForUpdates = api.getUpdateInfo
  api.getDismissedUpdateVersion = () => Promise.resolve(null)
  api.installUpdate = () => Promise.resolve()
  api.dismissUpdate = () => Promise.resolve()
  api.onUpdateAvailable = () => () => {}
  api.onUpdateDownloadProgress = () => () => {}
  api.getReleaseNotes = () => Promise.resolve('')
  api.getLatestReleaseVersion = () => Promise.resolve(undefined)
  api.getHomeDir = () => Promise.resolve('/Users/baseline')
  api.getNotificationsEnabled = () => Promise.resolve(true)
  api.getKeepAwakeWhileRunning = () => Promise.resolve(false)
  api.setKeepAwakeWhileRunning = () => Promise.resolve()
  api.getBrowserToolEnabled = () => Promise.resolve(true)
  api.setBrowserToolEnabled = () => Promise.resolve()
  api.getGenerativeUiInlineEnabled = () => Promise.resolve(true)
  api.setGenerativeUiInlineEnabled = () => Promise.resolve()
  const terminalIntegrationReady = {
    success: true as const,
    status: { supported: true, installed: true, pathReady: true, needsRepair: false, statusCode: 'ready' as const },
  }
  api.getTerminalIntegrationStatus = () => Promise.resolve(terminalIntegrationReady)
  api.loadPresetThemes = () => Promise.resolve([])
  api.getToolIconMappings = () => Promise.resolve({})
  api.localApps = {
    ...(api.localApps as object | undefined),
    getHostInfo: () => Promise.resolve({ platform: 'darwin', arch: 'arm64' }),
    getProductSpaceInstallStates: () => Promise.resolve([]),
    getProductSpaceWithdrawnInstallStates: () => Promise.resolve([]),
  }
  // Workspace / permissions / labels / server — stock "configured default" state.
  api.getWorkspaceSettings = () => Promise.resolve({}) // all-optional WorkspaceSettings
  api.onWorkspaceSettingsChanged = () => () => {}
  api.onSourcesChanged = () => () => {}
  api.getDefaultPermissionsConfig = () => Promise.resolve({
    config: null,
    path: '/Users/baseline/.polo-ai/permissions.json',
  })
  api.listLabels = () => Promise.resolve([])
  api.onLabelsChanged = () => () => {}
  api.getServerConfig = () => Promise.resolve({ enabled: false, port: 9100 })
  api.setServerConfig = () => Promise.resolve()
  api.getServerStatus = () => Promise.resolve({ running: false, host: '127.0.0.1', port: 9100, tls: false })
  api.getGenerativeUiCanvasEnabled = () => Promise.resolve(false)
  api.getWorkspacePermissionsConfig = () => Promise.resolve(null)
  api.getSources = () => Promise.resolve(mockSources)
  // Tab-shell hydration (TabShellContext): no web-app tabs in the baseline.
  api.getTabBrowserApps = () => Promise.resolve([])
  api.saveTabBrowserApps = () => Promise.resolve()
  // Favicon fallback IPC (SourceAvatar / icon-cache): production resolves this
  // main-side, possibly against a favicon service; the baseline answers with
  // an inline glyph so no request ever leaves the document.
  api.getLogoUrl = () => Promise.resolve(inlineLetterIcon('·', '#6b7280'))
  api.getNetworkProxySettings = () => Promise.resolve({ enabled: false })
  api.setNetworkProxySettings = () => Promise.resolve()
  // Writable side of the settings toggles (independent interaction probe R10):
  // every switch a settings page exposes must accept a real click. These
  // handlers complete the write in-memory ONLY — nothing persists and nothing
  // here represents real backend behavior.
  api.setNotificationsEnabled = () => Promise.resolve()
  api.setAutoCapitalisation = () => Promise.resolve()
  api.setSpellCheck = () => Promise.resolve()
  api.setSendMessageKey = () => Promise.resolve()
  api.setGenerativeUiCanvasEnabled = () => Promise.resolve()
  api.updateWorkspaceSetting = () => Promise.resolve()
  api.writePreferences = () => Promise.resolve({ success: true })
  api.writeWorkspaceImage = () => Promise.resolve()
  // POO-391 settings pages (the four React.lazy pages: profile /
  // notifications / conversation / about): stock answers for their capability
  // probes and toggles so the new baseline scenes render the pages' normal
  // bodies instead of their thin-client fallbacks. Deterministic values only;
  // writes complete in-memory like the toggles above.
  api.getCapabilityGates = () => Promise.resolve({ inline: true, canvas: false })
  api.getNotificationSoundEnabled = () => Promise.resolve(true)
  api.setNotificationSoundEnabled = () => Promise.resolve()
  api.getNotificationSupport = () => Promise.resolve(true)
  api.showNotification = () => Promise.resolve()
  api.getAutoUpdateEnabled = () => Promise.resolve(true) // the product default (shared/config/storage.ts)
  api.setAutoUpdateEnabled = () => Promise.resolve()
  api.getErrorReportingEnabled = () => Promise.resolve(true)
  api.setErrorReportingEnabled = () => Promise.resolve()
  api.openUrl = () => Promise.resolve()
  // POO-391 U5: launch-at-login as the app reads it (typed shape from
  // shared/types.ts — the real API returns the OS login-item pair). The
  // baseline is not a packaged build, so `supported: false` is the honest
  // state and the「登录时启动」row stays hidden like on a dev machine; the
  // write completes in-memory like the toggles above.
  api.getLaunchAtLogin = () => Promise.resolve({ supported: false, enabled: false })
  api.setLaunchAtLogin = () => Promise.resolve()
  // Native-menu broadcast subscriptions (the workspace-* scenes' TabShell
  // subscribes to onMenuCloseTab on mount; the baseline has no native menu).
  // Every member of the family is stubbed as a no-op returning its
  // unsubscribe function — pure listener registration, no backend data.
  api.onMenuNewChat = () => () => {}
  api.onMenuCloseTab = () => () => {}
  api.onMenuOpenSettings = () => () => {}
  api.onMenuKeyboardShortcuts = () => () => {}
  api.onMenuToggleSessionList = () => () => {}
  api.onMenuToggleSidebar = () => () => {}
  api.onMenuNewWindowFailed = () => () => {}
  // Diagnostics facts (the「关于与帮助」page's collapsed section): no admin
  // service configured — adminUrl stays null, so the terms/privacy rows hide
  // and the connectivity probe reports not_configured honestly.
  api.supportDiagnosticsInfo = () => Promise.resolve({
    app: { version: 'baseline', build: 'dev', os: 'darwin', osRelease: 'baseline', arch: 'arm64', packaged: false },
    adminUrl: null,
    diagLog: { enabled: true, path: '/baseline/.polo-ai/logs/diag.log' },
    credentialStore: { status: 'ready' },
    connectivity: { status: 'not_configured' },
  })
  // Silent "file missing" — the icon loaders treat null as fallback (types.ts
  // says Promise<string>, production IPC also returns null for missing files).
  api.readWorkspaceImage = () => Promise.resolve(null as never)
  // Account-security normal state (R11): the real AccountPasswordSettingsForm
  // submits through window.electronAPI.adminSetPassword. Length/mismatch
  // validation happens in the REAL useAdminPassword hook; this handler only
  // completes an accepted write in-memory — no secret is stored anywhere.
  api.adminSetPassword = (_password: string) => Promise.resolve({ success: true })
  api.getAllWorkspaceThemes = () => Promise.resolve({})
  api.onDefaultPermissionsChanged = () => () => {}
  api.relaunchApp = () => Promise.resolve()
  api.installTerminalIntegration = () => Promise.resolve(terminalIntegrationReady)
  api.uninstallTerminalIntegration = () => Promise.resolve(terminalIntegrationReady)
  api.getMessagingSupergroup = () => Promise.resolve(null)
  api.unbindMessagingSupergroup = () => Promise.resolve({ success: true })
  api.creatorSkillListBackups = () => Promise.resolve({ success: true, backups: [] })
  api.creatorSkillDeleteBackups = () => Promise.resolve({ success: true })
  // Unified ProductSpace Catalog (S01): three available apps, two of them
  // sourced from the fixture creator circle so the home surface shows the
  // normal directory + circle relation, not a fallback empty state.
  api.productSpaceGetCatalog = () => Promise.resolve({
    success: true,
    notModified: false,
    catalogRevision: 'baseline-rev-1',
    accessMode: 'online',
    warningCode: null,
    entries: [
      {
        kind: 'app',
        catalogEntryId: 'entry-meeting-notes',
        name: '会议纪要整理',
        description: '把会议材料整理成清晰的纪要。',
        availability: 'available',
        sources: [{ kind: 'creator_circle', circleId: 'circle-baseline-monthly', name: '晨星增长圈' }],
      },
      {
        kind: 'app',
        catalogEntryId: 'entry-report-generator',
        name: '数据报表生成器',
        description: '汇总数据，生成周期报表。',
        availability: 'available',
        sources: [{ kind: 'creator_circle', circleId: 'circle-baseline-monthly', name: '晨星增长圈' }],
      },
      {
        kind: 'app',
        catalogEntryId: 'entry-direct-app',
        name: '品牌语气分析',
        description: '分析对外文案的表达与语气。',
        availability: 'available',
        sources: [{ kind: 'organization', name: 'Polo 内置' }],
      },
    ],
    withdrawnEntries: [],
  })
  api.memberCircles = {
    list: () => Promise.resolve({ success: true, circles: fixtureCircleSnapshots }),
    listMemberships: () => Promise.resolve({ success: true, memberships: fixtureMemberships }),
    previewRenewal: (_membershipId: string) => Promise.resolve({
      success: true,
      purchaseUrl: '/c/baseline-share?renew=1',
      // C1 main-side resolution of the raw provider path against the
      // controlled creator origin (renderer/circle-purchase-url.ts re-verifies
      // it; without it the panel renders the fail-closed blocked banner).
      resolvedPurchaseUrl: 'https://creator.polo.z-h-ai.com/c/baseline-share?renew=1',
      purchaseUrlResolutionError: null,
      preview: {
        membershipId: 'ms-monthly',
        circleId: 'circle-baseline-monthly',
        billingCycle: 'month',
        periodKind: 'calendar_month',
        priceMinor: 2500,
        currency: 'CNY',
        anchorAt: '2026-10-01T00:00:00.000Z',
        projectedPeriodStartAt: '2026-11-01T00:00:00.000Z',
        projectedPeriodEndAt: '2026-11-30T00:00:00.000Z',
        periodCapEndAt: '2027-10-01T00:00:00.000Z',
        canRenew: true,
        capReason: null,
      },
    }),
    leave: () => Promise.resolve({ success: false, errorCode: 'conflict', message: 'fixture: not leaveable' }),
    getOrder: () => Promise.resolve({ success: false, errorCode: 'not_found', message: 'fixture: not found' }),
    getCheckoutResult: () => Promise.resolve({ success: false, errorCode: 'not_found', message: 'fixture: not found' }),
    getUpdates: () => Promise.resolve({ success: true, updates: { availability: 'upstream_pending', contractGap: 'G2' } }),
    getProfile: () => Promise.resolve({ success: true, profile: { availability: 'upstream_pending', contractGap: 'G3' } }),
    getSupport: () => Promise.resolve({ success: true, support: { availability: 'upstream_pending', contractGap: 'G4' } }),
  }
  // ProductSpace skills dialog (管理技能, D-ASSISTANT-REUSE deferred page):
  // read path serves the parsed fixture catalog; the two write handlers
  // complete in-memory ONLY (same contract as the settings toggles above).
  api.productSpaceListSkills = (productSpaceId: string) => Promise.resolve({
    success: true as const,
    productSpaceId,
    accessMode: 'active',
    entries: fixtureSkillEntries,
    withdrawnEntries: fixtureWithdrawnSkillEntries,
  })
  api.getSkills = (_workspaceId: string, _workingDirectory?: string) => Promise.resolve(fixtureInstalledSkills)
  api.productSpaceSetSkillEnablement = (_spaceId: string, instanceId: string, enabled: boolean) => {
    for (const entry of fixtureSkillEntries) {
      if (entry.artifactInstanceId === instanceId) entry.enabled = enabled
    }
    return Promise.resolve({
      success: true as const,
      mutation: { productSpaceId: 'personal-space', artifactInstanceId: instanceId, enabled },
      catalog: { entries: fixtureSkillEntries },
    })
  }
  api.productSpaceInstallSkill = (_spaceId: string, instanceId: string) => {
    const entry = fixtureSkillEntries.find(candidate => candidate.artifactInstanceId === instanceId)
    if (!entry) return Promise.resolve({ success: false as const, errorCode: 'not_found', message: 'fixture: unknown skill' })
    fixtureInstalledSkills[0] = {
      ...fixtureInstalledSkills[0],
      slug: 'prepared-' + instanceId,
      canonicalInstallation: {
        ...fixtureInstalledSkills[0].canonicalInstallation!,
        slug: 'prepared-' + instanceId,
        version: entry.version.version,
        canonicalSource: {
          ...fixtureInstalledSkills[0].canonicalInstallation!.canonicalSource,
          subjectId: instanceId,
          versionId: entry.version.versionId,
        },
      },
    }
    return Promise.resolve({ success: true as const })
  }
}

