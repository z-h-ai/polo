import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'

// POO-221 D2 stubs (same edges the composer harnesses stub — module-load
// only; no assertion below is affected).
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, resolvedMode: 'light' }),
}))
mock.module('@/components/app-shell/input/FreeFormInput', () => ({
  FreeFormInput: () => createElement('div', { 'data-testid': 'empty-state-composer' }),
}))
mock.module('@/components/project-context/ProjectFileLibrary', () => ({
  ProjectFileLibrary: () => createElement('div', { 'data-testid': 'pc-library' }),
}))
mock.module('@/components/project-context/ProjectPinPane', () => ({
  ProjectPinPane: () => null,
}))
mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchPrimaryClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))
mock.module('@/lib/navigate', () => ({
  TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated',
  routes: { view: { allSessions: (id: string) => `session:${id}` } },
  navigate: () => {},
}))

/**
 * POO-240 U4b (P11 裁决 5) — the ONE-SHOT "your personal history was placed
 * in this project" line on the project conversation empty state. Every input
 * is data the surface already has (the entry atom's `origin`/`targetProjectId`
 * + the project's session metas) — no new persistence. The line shows ONLY
 * when: the committed space is personal, the entered project IS this scope's
 * first-entry target (`origin === 'observed'`), and the project's session
 * list is non-empty with EVERY session carrying `historyMigration` (all
 * migrated). An empty list (nothing migrated — failed, or on a remote
 * workspace runtime) never shows it; the first session WITHOUT the stamp
 * (a conversation the user created here) makes it disappear — that IS the
 * "one-shot". `created` origins and enterprise spaces never see it.
 */

GlobalRegistrator.register()
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { getRuntimeEnvironment: () => 'electron', pcSearchAssets: async () => [] },
})
setupI18n()

const { cleanup, render, screen } = await import('@testing-library/react')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { ActionRegistryProvider } = await import('@/actions')
const { TooltipProvider } = await import('@polo-ai/ui')
const { I18nextProvider: I18nProvider } = await import('react-i18next')
// FIX4: the pane tree touches the module-level project-context list caches —
// reset both families before every case (same seam the hook suites use).
const { __resetProjectListCachesForTests } = await import('../useProjectAssets')
const { __resetProjectFactsCacheForTests } = await import('../useProjectFacts')
const { ProjectConversationEmptyState } = await import('../ProjectConversationEmptyState')
const { setActiveProject } = await import('@/components/projects/projects-bus')
const { ProductSpaceProvider } = await import('@/context/ProductSpaceContext')
const { createProductSpaceContextKey } = await import('@/lib/product-space-storage')
const { defaultProjectEntryStateAtom } = await import('@/atoms/default-project-entry')
const { sessionMetaMapAtom } = await import('@/atoms/sessions')
type DefaultProjectEntryState = import('@/atoms/default-project-entry').DefaultProjectEntryState
type SessionMeta = import('@/atoms/sessions').SessionMeta
type ActiveProjectRef = import('@/components/projects/projects-bus').ActiveProjectRef

const ACCOUNT = 'account-notice'
const SPACE = 'space-personal-notice'
const ENTERPRISE_SPACE = 'space-org-notice'
const PROJECT = 'pj-observed-target'

const jotaiStore = getDefaultStore()

const PERSONAL_SPACE_CTX = {
  accountId: ACCOUNT,
  activeProductSpaceId: SPACE,
  activeProductSpace: {
    kind: 'personal',
    id: SPACE,
    name: '个人空间',
    accessMode: 'active',
    payer: { kind: 'account' },
  },
  productSpaces: [],
  allProductSpaces: [],
  personalProductSpaceId: SPACE,
  productSpaceContextKey: createProductSpaceContextKey(ACCOUNT, SPACE),
  contextVersion: 1,
  pendingSwitch: null,
  onSelectProductSpace: () => {},
  onRequestSwitch: async () => {},
  onConfirmStopAndSwitch: () => {},
  onRetryFailedStops: () => {},
  onRetryTargetLoad: () => {},
  onCancelSwitch: () => {},
  onDismissTargetAccessLost: () => {},
  onStopSwitchExecution: () => {},
}

const ENTERPRISE_SPACE_CTX = {
  ...PERSONAL_SPACE_CTX,
  activeProductSpaceId: ENTERPRISE_SPACE,
  activeProductSpace: {
    kind: 'enterprise',
    id: ENTERPRISE_SPACE,
    enterpriseId: 'ent-notice',
    name: '组织空间',
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: 'ent-notice' },
  },
  productSpaceContextKey: createProductSpaceContextKey(ACCOUNT, ENTERPRISE_SPACE),
}

/** The entered project — personal rows omit the enterprise id. */
const ACTIVE_PROJECT: ActiveProjectRef = {
  accountId: ACCOUNT,
  organizationProductSpaceId: SPACE,
  organizationEnterpriseId: undefined,
  projectId: PROJECT,
  name: '默认项目',
  myRole: 'owner',
}

/** A settled first-entry result. */
function entryState(origin: 'observed' | 'created', targetProjectId: string | null = PROJECT): DefaultProjectEntryState {
  return {
    status: 'settled',
    outcome: 'none',
    targetProjectId,
    origin,
    settledAt: Date.now(),
  }
}

function migratedSession(id: string, withStamp = true): SessionMeta {
  return {
    id,
    workspaceId: 'ws-1',
    projectId: PROJECT,
    name: `迁入的对话 ${id}`,
    preview: '旧内容',
    ...(withStamp ? { historyMigration: { class: 'rewrite' } } : {}),
  }
}

const Provider = AppShellProvider as unknown as (
  props: { children?: ReactElement; value?: unknown },
) => ReactElement
const RegistryProvider = ActionRegistryProvider as unknown as (
  props: { children?: ReactElement },
) => ReactElement
const TooltipWrapper = TooltipProvider as unknown as (
  props: { children?: ReactElement },
) => ReactElement
const SpaceProvider = ProductSpaceProvider as unknown as (
  props: { children?: ReactElement; value?: unknown },
) => ReactElement
const LooseEmptyState = ProjectConversationEmptyState as unknown as (
  props: Record<string, unknown>,
) => ReactElement

function withProviders(child: ReactElement) {
  return createElement(RegistryProvider, {}, createElement(TooltipWrapper, {}, createElement(
    I18nProvider,
    { i18n },
    createElement(SpaceProvider, { value: PERSONAL_SPACE_CTX }, createElement(
      Provider,
      { value: {
        onCreateSession: async () => ({ id: 'x' }),
        onSendMessage: () => {},
        filePreview: null,
        filePreviewVisible: false,
      } },
      child,
    )),
  )))
}

function renderNoticeState(props: Record<string, unknown> = {}) {
  return render(withProviders(createElement(LooseEmptyState, {
    accountId: ACCOUNT,
    workspaceId: 'ws-1',
    productSpaceId: SPACE,
    projectName: '默认项目',
    ...props,
  })))
}

beforeEach(async () => {
  __resetProjectListCachesForTests()
  __resetProjectFactsCacheForTests()
  await i18n.changeLanguage('zh-Hans')
  setActiveProject({ ...ACTIVE_PROJECT })
  jotaiStore.set(defaultProjectEntryStateAtom, {
    [createProductSpaceContextKey(ACCOUNT, SPACE)]: entryState('observed'),
  })
  jotaiStore.set(sessionMetaMapAtom, new Map([
    ['s-mig-1', migratedSession('s-mig-1')],
    ['s-mig-2', migratedSession('s-mig-2')],
  ]))
})

afterEach(() => {
  cleanup()
  setActiveProject(null)
  jotaiStore.set(defaultProjectEntryStateAtom, {})
  jotaiStore.set(sessionMetaMapAtom, new Map())
})

describe('ProjectConversationEmptyState 迁入说明（POO-240 U4b 裁决 5）', () => {
  it('个人 + observed + 本作用域 targetProjectId + 列表全为迁入会话 → 显示说明行', () => {
    renderNoticeState()
    const notice = screen.getByTestId('project-history-migration-notice')
    expect(notice.textContent).toBe(String(i18n.t('project.historyMigration.observedTargetNotice')))
  })

  it('origin 为 created（本作用域首进自动建的默认项目）→ 不显示', () => {
    jotaiStore.set(defaultProjectEntryStateAtom, {
      [createProductSpaceContextKey(ACCOUNT, SPACE)]: entryState('created'),
    })
    renderNoticeState()
    expect(screen.queryByTestId('project-history-migration-notice')).toBeNull()
  })

  it('项目列表为空（迁移没发生/失败/远程 workspace）→ 不显示', () => {
    jotaiStore.set(sessionMetaMapAtom, new Map())
    renderNoticeState()
    expect(screen.queryByTestId('project-history-migration-notice')).toBeNull()
  })

  it('列表里出现非迁入会话（用户在此项目新建了第一条对话）→ 说明自然消失', () => {
    jotaiStore.set(sessionMetaMapAtom, new Map([
      ['s-mig-1', migratedSession('s-mig-1')],
      ['s-new-1', migratedSession('s-new-1', false)],
    ]))
    renderNoticeState()
    expect(screen.queryByTestId('project-history-migration-notice')).toBeNull()
  })

  it('判定未落定（pending）→ 不显示', () => {
    jotaiStore.set(defaultProjectEntryStateAtom, {
      [createProductSpaceContextKey(ACCOUNT, SPACE)]: { status: 'pending', startedAt: Date.now() },
    })
    renderNoticeState()
    expect(screen.queryByTestId('project-history-migration-notice')).toBeNull()
  })

  it('进入的不是本作用域的 targetProjectId → 不显示', () => {
    setActiveProject({ ...ACTIVE_PROJECT, projectId: 'pj-another' })
    renderNoticeState()
    expect(screen.queryByTestId('project-history-migration-notice')).toBeNull()
  })

  it('企业空间不显示（同夹具下 observed + 全迁入列表也压不住）', () => {
    setActiveProject({ ...ACTIVE_PROJECT, organizationProductSpaceId: ENTERPRISE_SPACE, organizationEnterpriseId: 'ent-notice' })
    jotaiStore.set(defaultProjectEntryStateAtom, {
      [createProductSpaceContextKey(ACCOUNT, ENTERPRISE_SPACE)]: entryState('observed'),
    })
    render(withProviders(createElement(SpaceProvider, { value: ENTERPRISE_SPACE_CTX }, createElement(
      RegistryProvider,
      {},
      createElement(TooltipWrapper, {}, createElement(I18nProvider, { i18n }, createElement(
        Provider,
        { value: {
          onCreateSession: async () => ({ id: 'x' }),
          onSendMessage: () => {},
          filePreview: null,
          filePreviewVisible: false,
        } },
        createElement(LooseEmptyState, {
          accountId: ACCOUNT,
          workspaceId: 'ws-1',
          productSpaceId: ENTERPRISE_SPACE,
          projectName: '默认项目',
          enterpriseId: 'ent-notice',
          viewerRole: 'owner',
        }),
      ))),
    ))))
    expect(screen.queryByTestId('project-history-migration-notice')).toBeNull()
  })
})
