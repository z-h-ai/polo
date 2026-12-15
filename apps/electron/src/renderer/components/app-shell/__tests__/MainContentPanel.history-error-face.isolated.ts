/** POO-269 UI-2b review — the UB2 history-failed face covers BOTH committed
 * space kinds on the project tab.
 *
 * `useProjectEntry` fails a committed entry's fresh `getSessions()` read into
 * `history-failed` regardless of the space kind, so MainContentPanel's
 * `historyErrorActive` predicate must accept an enterprise AND a personal
 * committed scope. Otherwise a personal project tab whose history is UNKNOWN
 * would fall through to the sendable zero-write landing page, whose first
 * send creates a session bound to the entered project — a duplicate
 * conversation invited by an unknown history (the exact outcome the UB2 face
 * exists to prevent).
 *
 * Harness: the REAL MainContentPanel mounts (this IS the unit under test),
 * with the real ProjectConversationEmptyState graph (same edge stubs as its
 * own isolated harness) and the heavy sibling pages stubbed at the module
 * edge. Run alone to keep module mocks isolated. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement, ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { setActiveProject, type ActiveProjectRef } from '@/components/projects/projects-bus'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, resolvedMode: 'light' }),
  useOptionalTheme: () => undefined,
}))
// The heavy sibling pages of the sessions branch — not under test here.
mock.module('@/pages', () => ({
  SourceInfoPage: () => null,
  ChatPage: () => null,
}))
mock.module('@/pages/settings/settings-pages', () => ({
  getSettingsPageComponent: () => null,
}))
mock.module('@/pages/SkillInfoPage', () => ({ default: () => null }))
mock.module('@/components/automations/AutomationInfoPage', () => ({
  AutomationInfoPage: () => null,
}))
mock.module('@/components/app-shell/SendResourceToWorkspaceDialog', () => ({
  SendResourceToWorkspaceDialog: () => null,
}))
mock.module('@/components/app-shell/MultiSelectPanel', () => ({
  MultiSelectPanel: () => null,
}))
// Selection/session hooks — inert; multi-select is not under test. The real
// module surface stays (other graph modules import more of it); only the
// four hooks MainContentPanel destructures are overridden.
const realUseSession = await import('@/hooks/useSession')
mock.module('@/hooks/useSession', () => ({
  ...realUseSession,
  useSessionSelection: () => ({ clearMultiSelect: () => {} }),
  useIsMultiSelectActive: () => false,
  useSelectedIds: () => [],
  useSelectionCount: () => 0,
}))
const inertSelection = {
  useIsMultiSelectActive: () => false,
  useSelectionCount: () => 0,
  useSelectedIds: () => [],
  useSelection: () => ({ clearMultiSelect: () => {} }),
}
mock.module('@/hooks/useEntitySelection', () => ({
  sourceSelection: inertSelection,
  skillSelection: inertSelection,
  automationSelection: inertSelection,
}))
mock.module('@/hooks/useManagedSkills', () => ({
  useManagedSkills: () => ({ statusBySlug: {}, setSkillsEnabledBulk: async () => {} }),
}))
mock.module('@/hooks/useProjectEntry', () => ({
  useProjectEntry: () => ({ retryEntry: () => {} }),
}))
// The sessions branch is reached with a sessions nav state WITHOUT a
// selected session — exactly the landing-page window.
const SESSIONS_NAV = { navigator: 'sessions', filter: { kind: 'allSessions' }, details: null }
const realNavigation = await import('@/contexts/NavigationContext')
mock.module('@/contexts/NavigationContext', () => ({
  ...realNavigation,
  useNavigation: () => ({ navigationState: SESSIONS_NAV }),
  useNavigationState: () => SESSIONS_NAV,
}))
// The real ProjectConversationEmptyState mounts only if the face FAILS to
// win — stub its heavy leaves exactly like its own harness does.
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

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { getRuntimeEnvironment: () => 'electron' },
})

const { render, screen, cleanup } = await import('@testing-library/react')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { ProductSpaceProvider } = await import('@/context/ProductSpaceContext')
const { ActionRegistryProvider } = await import('@/actions')
const { TooltipProvider } = await import('@polo-ai/ui')
const { projectEntryAtom, PROJECT_ENTRY_IDLE } = await import('@/atoms/project-entry')
const { MainContentPanel } = await import('../MainContentPanel')

const jotaiStore = getDefaultStore()

const ACCOUNT_ID = 'account-mcp'
const SPACE_ID = 'space-mcp'

function spaceValue(kind: 'personal' | 'enterprise') {
  const activeProductSpace = kind === 'personal'
    ? { kind, id: SPACE_ID, name: '我的空间', accessMode: 'active', payer: { kind: 'account' } }
    : { kind, id: SPACE_ID, enterpriseId: 'ent-mcp', name: '交付协作空间', role: 'owner', accessMode: 'active', payer: { kind: 'enterprise', enterpriseId: 'ent-mcp' } }
  return {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: SPACE_ID,
    activeProductSpace,
    productSpaces: [activeProductSpace],
    allProductSpaces: [activeProductSpace],
    personalProductSpaceId: kind === 'personal' ? SPACE_ID : 'space-personal-other',
    productSpaceContextKey: createProductSpaceContextKey(ACCOUNT_ID, SPACE_ID),
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: () => {},
    onRetryFailedStops: () => {},
    onRetryTargetLoad: () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
}

function tree(kind: 'personal' | 'enterprise'): ReactElement {
  const I18n = I18nextProvider as unknown as (props: { children?: ReactNode }) => ReactElement
  const Registry = ActionRegistryProvider as unknown as (props: { children?: ReactNode }) => ReactElement
  const Tooltip = TooltipProvider as unknown as (props: { children?: ReactNode }) => ReactElement
  const SpaceProvider = ProductSpaceProvider as unknown as (props: { children?: ReactNode; value?: unknown }) => ReactElement
  const ShellProvider = AppShellProvider as unknown as (props: { children?: ReactNode; value?: unknown }) => ReactElement
  const LooseMainContentPanel = MainContentPanel as unknown as (props?: Record<string, unknown>) => ReactElement
  return createElement(I18n, {}, createElement(Registry, {}, createElement(Tooltip, {}, createElement(
    SpaceProvider,
    { value: spaceValue(kind) },
    createElement(ShellProvider, {
      value: {
        activeWorkspaceId: 'ws-mcp',
        workspaces: [{ id: 'ws-mcp' }],
        sessionStatuses: [],
        labels: [],
        isCompactMode: false,
      },
    }, createElement(LooseMainContentPanel)),
  )))) as ReactElement
}

const ENTERED_PROJECT: ActiveProjectRef = {
  accountId: ACCOUNT_ID,
  organizationProductSpaceId: SPACE_ID,
  organizationEnterpriseId: 'ent-mcp',
  projectId: 'pj-mcp',
  name: '竞品定价调研',
  myRole: 'owner',
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-Hans')
  jotaiStore.set(projectEntryAtom, PROJECT_ENTRY_IDLE)
  setActiveProject(ENTERED_PROJECT)
})

afterEach(() => {
  setActiveProject(null)
  jotaiStore.set(projectEntryAtom, PROJECT_ENTRY_IDLE)
  cleanup()
})

describe('MainContentPanel history-failed face covers both committed space kinds (POO-269 UI-2b review)', () => {
  it('个人项目 tab：getSessions 失败（history-failed）→ 历史失败面，绝不渲染可发送的零会话落地页', () => {
    jotaiStore.set(projectEntryAtom, {
      accountId: ACCOUNT_ID,
      productSpaceId: SPACE_ID,
      generation: 1,
      phase: 'history-failed',
      origin: 'home',
    })
    render(tree('personal'))

    // The persistent UB2 face wins… (the title carries the committed scope's
    // name — MainContentPanel passes the space summary's name).
    expect(screen.getByTestId('project-entry-history-error')).toBeTruthy()
    expect(screen.getByTestId('project-entry-history-error').textContent).toContain('我的空间')
    // …and the sendable landing page NEVER mounts (its composer would create
    // a session bound to the entered project on the first send).
    expect(screen.queryByTestId('project-entry-empty')).toBeNull()
    expect(screen.queryByTestId('empty-state-composer')).toBeNull()
  })

  it('企业同夹具对照：history-failed 面行为不变', () => {
    jotaiStore.set(projectEntryAtom, {
      accountId: ACCOUNT_ID,
      productSpaceId: SPACE_ID,
      generation: 1,
      phase: 'history-failed',
      origin: 'home',
    })
    render(tree('enterprise'))

    expect(screen.getByTestId('project-entry-history-error')).toBeTruthy()
    expect(screen.queryByTestId('project-entry-empty')).toBeNull()
    expect(screen.queryByTestId('empty-state-composer')).toBeNull()
  })
})
