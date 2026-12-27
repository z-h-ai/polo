import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import type { PermissionMode } from '@polo-ai/shared/agent/modes'

// POO-391 真机验收缺陷② (fix-E): the zero-write empty drafts follow the
// workspace permission defaults. 「新建会话」 in a committed space re-lands the
// project conversation empty state WITHOUT creating a session, and the scope
// draft kept whatever mode the user Shift+Tab'd into it earlier — so after
// the workspace default moved (settings save AND 恢复默认设置, both through
// loadWorkspacePermissionDefaults → defaultPermissionMode), the "new"
// conversation started on a mode the user may have just disabled.
//
// Harness model: the same module-edge stubs as ProjectConversationEmptyState
// .isolated.ts, with a composer stand-in that can PICK an explicit mode and
// reports the effective one; each test uses its OWN account id so the
// module-level scopeDrafts map partitions per test without a reset seam.

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, resolvedMode: 'light' }),
}))
mock.module('@/context/DismissibleLayerContext', () => ({
  useRegisterDismissibleLayer: () => {},
}))
mock.module('@/components/project-context/ProjectFileLibrary', () => ({
  ProjectFileLibrary: () => createElement('div', { 'data-testid': 'pc-library' }),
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

const navigatedTo: string[] = []
mock.module('@/lib/navigate', () => ({
  NAVIGATE_EVENT: 'polo-ai-navigate',
  GLOBAL_SETTINGS_EVENT: 'polo-ai-global-settings',
  TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated',
  routes: { view: { allSessions: (id: string) => `session:${id}` } },
  navigate: (route: string) => {
    navigatedTo.push(route)
  },
  openGlobalSettings: () => {},
}))

GlobalRegistrator.register()
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { getRuntimeEnvironment: () => 'electron' },
})
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { ActionRegistryProvider } = await import('@/actions')
const { TooltipProvider } = await import('@polo-ai/ui')
const { __resetProjectListCachesForTests } = await import('../useProjectAssets')
const { __resetProjectFactsCacheForTests } = await import('../useProjectFacts')
const { ProjectConversationEmptyState } = await import('../ProjectConversationEmptyState')
const { setActiveProject } = await import('@/components/projects/projects-bus')
const { projectEntryAtom, projectEntrySendNoticesAtom, projectOnboardingIntentAtom, projectEmptyPrefillAtom, PROJECT_ENTRY_IDLE } = await import('@/atoms/project-entry')
const { resetProjectMembersStoreForTests } = await import('../project-members-store')
const { resetProjectSigninStateForTests } = await import('../project-signin-state')
const { DEFAULT_PERMISSION_MODE } = await import('@polo-ai/shared/agent/modes')

// POO-565: two base modes — the read-only 'safe' permission mode is now the
// session-level plan overlay, not a selectable mode.
const ENABLED_ALL: PermissionMode[] = ['ask', 'allow-all']

/** The composer stand-in: mirrors the contract the surface binds — the
 * effective permission mode reads back on data-permission-mode, the three
 * pick buttons write an EXPLICIT draft mode through onPermissionModeChange
 * (the Shift+Tab / dropdown path), and the send button runs the submit gate
 * before handing off so the STORED draft mode is observable through the
 * create-session options. */
mock.module('@/components/app-shell/input/FreeFormInput', () => ({
  FreeFormInput: (props: {
    onSubmit?: (message: string) => void
    submitGate?: () => boolean
    permissionMode?: string
    onPermissionModeChange?: (mode: 'ask' | 'allow-all') => void
    gateNotice?: string | null
    toolbarLeadingSlot?: ReactElement
  }) => createElement('div', {
    'data-testid': 'empty-state-composer',
    'data-permission-mode': props.permissionMode ?? '',
  },
    props.gateNotice
      ? createElement('div', { 'data-testid': 'project-entry-send-notice', role: 'status' }, props.gateNotice)
      : null,
    props.toolbarLeadingSlot ?? null,
    (['ask', 'allow-all'] as const).map(mode => createElement('button', {
      type: 'button',
      key: mode,
      'data-testid': `pick-${mode}`,
      onClick: () => props.onPermissionModeChange?.(mode),
    }, mode)),
    createElement('button', {
      type: 'button',
      'data-testid': 'empty-state-send',
      onClick: () => {
        if (props.submitGate && !props.submitGate()) return
        props.onSubmit?.('hello project')
      },
    }),
  ),
}))

const jotaiStore = getDefaultStore()

interface ScopeFixture {
  accountId: string
  workspaceId: string
  productSpaceId: string
  enterpriseId: string
  projectId: string
  projectName: string
  viewerRole: 'owner'
}

/** One ISOLATED account per test: the module scopeDrafts map and the sweep
 * scope-prefix partition by account, so no test sees another's drafts. */
function makeScope(accountId: string, productSpaceId: string, projectId: string): ScopeFixture {
  return {
    accountId,
    workspaceId: `ws-${accountId}`,
    productSpaceId,
    enterpriseId: `ent-${accountId}`,
    projectId,
    projectName: '华东区销售资料库',
    viewerRole: 'owner',
  }
}

function activeProjectOf(scope: ScopeFixture) {
  return {
    accountId: scope.accountId,
    organizationProductSpaceId: scope.productSpaceId,
    organizationEnterpriseId: scope.enterpriseId,
    projectId: scope.projectId,
    name: scope.projectName,
    myRole: scope.viewerRole,
  }
}

/** Installs the pm/pc transport stubs for THIS scope and hands back the
 * create-session option recorder (the stored-draft-mode probe). */
function makeHarness(scope: ScopeFixture): { createOptions: Array<Record<string, unknown>> } {
  const createOptions: Array<Record<string, unknown>> = []
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getRuntimeEnvironment: () => 'electron',
      pmListProjectMembers: async () => ({
        contractVersion: 'poo205-contract-r1',
        projectId: scope.projectId,
        members: [
          { accountId: scope.accountId, displayName: '李明', role: scope.viewerRole, createdAt: '2026-11-08T00:00:00.000Z' },
        ],
      }),
      pmListOrganizationColleagues: async () => ({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: scope.enterpriseId,
        colleagues: [],
      }),
      pcSearchAssets: async () => [],
      adminPrefetchComputeSelection: async () => ({ prefetched: false, reason: 'no-scope' }),
      ppromptList: async () => ({
        contractVersion: 1,
        projectId: scope.projectId,
        revision: 'r-defaults',
        canReview: false,
        prompts: [],
      }),
    },
  })
  return { createOptions }
}

interface SurfaceContext {
  defaultPermissionMode?: PermissionMode
  enabledModes?: PermissionMode[]
  onCreateSession: (workspaceId: string, options?: Record<string, unknown>) => Promise<unknown>
  onSendMessage: (...args: unknown[]) => void
  onSessionOptionsChange?: (...args: unknown[]) => void
  sessionOptions?: Map<string, unknown>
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

function withProviders(child: ReactElement) {
  return createElement(RegistryProvider, {}, createElement(TooltipWrapper, {}, createElement(
    I18nextProvider,
    { i18n },
    child,
  )))
}

/** Renders (or rerenders) the surface for a scope with a context slice; the
 * returned view carries rerender/unmount for the default-change sequences. */
function renderSurface(scope: ScopeFixture, contextValue: SurfaceContext, productSpaceIdOverride?: string) {
  const element = createElement(Provider, { value: contextValue }, createElement(
    ProjectConversationEmptyState,
    {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      productSpaceId: productSpaceIdOverride ?? scope.productSpaceId,
      projectName: scope.projectName,
      viewerRole: scope.viewerRole,
      enterpriseId: scope.enterpriseId,
    },
  ))
  return render(withProviders(element))
}

function badgeMode(): string {
  return screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode') ?? ''
}

beforeEach(async () => {
  __resetProjectListCachesForTests()
  __resetProjectFactsCacheForTests()
  resetProjectMembersStoreForTests()
  resetProjectSigninStateForTests()
  await i18n.changeLanguage('zh-Hans')
  navigatedTo.length = 0
  jotaiStore.set(projectEntryAtom, PROJECT_ENTRY_IDLE)
  jotaiStore.set(projectEntrySendNoticesAtom, [])
  jotaiStore.set(projectOnboardingIntentAtom, null)
  jotaiStore.set(projectEmptyPrefillAtom, null)
})

afterEach(() => {
  setActiveProject(null)
  cleanup()
})

describe('ProjectConversationEmptyState — empty drafts follow the workspace permission defaults (POO-391 缺陷②)', () => {
  it('(a) a live default change makes the picked empty draft follow the new default; the first send carries NO explicit mode', async () => {
    const scope = makeScope('acct-fixe-a', 'space-fixe-a', 'pj-fixe-a')
    setActiveProject(activeProjectOf(scope))
    const { createOptions } = makeHarness(scope)
    const base: SurfaceContext = {
      defaultPermissionMode: 'ask',
      enabledModes: [...ENABLED_ALL],
      onCreateSession: async (_workspaceId, options) => {
        createOptions.push(options ?? {})
        return { id: 'session-a', productSpaceId: scope.productSpaceId, accountId: scope.accountId, projectId: scope.projectId }
      },
      onSendMessage: () => {},
    }
    const view = renderSurface(scope, base)
    expect(badgeMode()).toBe('ask')

    // The user Shift+Tab's an explicit pick onto the draft.
    fireEvent.click(screen.getByTestId('pick-ask'))
    expect(badgeMode()).toBe('ask')

    // Settings save / 恢复默认设置 reload the defaults → the SAME mounted
    // surface sees defaultPermissionMode move (defined → defined, different).
    view.rerender(withProviders(createElement(Provider, { value: { ...base, defaultPermissionMode: 'allow-all' } }, createElement(
      ProjectConversationEmptyState,
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectName: scope.projectName,
        viewerRole: scope.viewerRole,
        enterpriseId: scope.enterpriseId,
      },
    ))))
    expect(badgeMode()).toBe('allow-all')

    // The stored draft follows too — the first send creates the session with
    // NO explicit permission mode (it inherits the workspace default).
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createOptions).toHaveLength(1))
    expect(createOptions[0]!.permissionMode).toBeUndefined()
    expect(navigatedTo).toEqual(['session:session-a'])
  })

  it('(a) a default change sweeps EVERY empty draft of the space — also the one whose surface is not mounted', async () => {
    const scope = makeScope('acct-fixe-b', 'space-fixe-b', 'pj-fixe-b1')
    setActiveProject(activeProjectOf(scope))
    makeHarness(scope)
    const base: SurfaceContext = {
      defaultPermissionMode: 'ask',
      enabledModes: [...ENABLED_ALL],
      onCreateSession: async () => ({ id: 'session-b', productSpaceId: scope.productSpaceId, accountId: scope.accountId, projectId: scope.projectId }),
      onSendMessage: () => {},
    }
    const first = renderSurface(scope, base)
    fireEvent.click(screen.getByTestId('pick-allow-all'))
    expect(badgeMode()).toBe('allow-all')
    first.unmount()

    // Another project of the SAME space mounts with the moved default: its
    // own draft is fresh, and the sweep covers pj-fixe-b1's parked draft too.
    const otherProject = { ...activeProjectOf(scope), projectId: 'pj-fixe-b2', name: scope.projectName }
    setActiveProject(otherProject)
    renderSurface(scope, { ...base, defaultPermissionMode: 'allow-all', enabledModes: ['ask', 'allow-all'] })
    expect(badgeMode()).toBe('allow-all')
    cleanup()

    // 「新建会话」 re-lands project 1's empty state: the stale pick is gone.
    setActiveProject(activeProjectOf(scope))
    const createOptions: Array<Record<string, unknown>> = []
    const remounted = renderSurface(scope, {
      ...base,
      defaultPermissionMode: 'allow-all',
      enabledModes: ['ask', 'allow-all'],
      onCreateSession: async (_workspaceId, options) => {
        createOptions.push(options ?? {})
        return { id: 'session-b1', productSpaceId: scope.productSpaceId, accountId: scope.accountId, projectId: scope.projectId }
      },
    })
    expect(badgeMode()).toBe('allow-all')
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createOptions).toHaveLength(1))
    expect(createOptions[0]!.permissionMode).toBeUndefined()
    remounted.unmount()
  })

  it('(b) a live pick that drops out of the cyclable list falls back to the default', async () => {
    const scope = makeScope('acct-fixe-c', 'space-fixe-c', 'pj-fixe-c')
    setActiveProject(activeProjectOf(scope))
    const { createOptions } = makeHarness(scope)
    const base: SurfaceContext = {
      defaultPermissionMode: 'ask',
      enabledModes: [...ENABLED_ALL],
      onCreateSession: async (_workspaceId, options) => {
        createOptions.push(options ?? {})
        return { id: 'session-c', productSpaceId: scope.productSpaceId, accountId: scope.accountId, projectId: scope.projectId }
      },
      onSendMessage: () => {},
    }
    const view = renderSurface(scope, base)
    fireEvent.click(screen.getByTestId('pick-allow-all'))
    expect(badgeMode()).toBe('allow-all')

    // POO-565: with only two base modes the old "picked mode drops out of the
    // cyclable list" state is unrepresentable — a list shorter than 2 falls
    // back to the shared default pair, which still contains the pick.
    view.rerender(withProviders(createElement(Provider, { value: { ...base, enabledModes: ['ask'] } }, createElement(
      ProjectConversationEmptyState,
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectName: scope.projectName,
        viewerRole: scope.viewerRole,
        enterpriseId: scope.enterpriseId,
      },
    ))))
    expect(badgeMode()).toBe('allow-all')
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createOptions).toHaveLength(1))
    expect(createOptions[0]!.permissionMode).toBe('allow-all')
  })

  it('(b) the repro sequence — default moved AND the old pick disabled — resets the parked draft on 「新建会话」 remount', async () => {
    const scope = makeScope('acct-fixe-d', 'space-fixe-d', 'pj-fixe-d')
    setActiveProject(activeProjectOf(scope))
    makeHarness(scope)
    // Step 1+2: default 「变更前确认」, the user picks an explicit mode.
    const first = renderSurface(scope, { defaultPermissionMode: 'ask', enabledModes: [...ENABLED_ALL], onCreateSession: async () => ({ id: 'x' }), onSendMessage: () => {} })
    fireEvent.click(screen.getByTestId('pick-allow-all'))
    expect(badgeMode()).toBe('allow-all')
    first.unmount()
    // Step 3+4: the workspace default is now 「完全访问」 with only 计划模式 +
    // 完全访问 cyclable; clicking 「新建会话」 re-lands the empty state with
    // the parked draft — it must start on the new default, not the disabled
    // pick.
    const createOptions: Array<Record<string, unknown>> = []
    renderSurface(scope, {
      defaultPermissionMode: 'allow-all',
      enabledModes: ['ask', 'allow-all'],
      onCreateSession: async (_workspaceId, options) => {
        createOptions.push(options ?? {})
        return { id: 'session-d', productSpaceId: scope.productSpaceId, accountId: scope.accountId, projectId: scope.projectId }
      },
      onSendMessage: () => {},
    })
    expect(badgeMode()).toBe('allow-all')
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createOptions).toHaveLength(1))
    expect(createOptions[0]!.permissionMode).toBeUndefined()
  })

  it('(c) the default-change sweep never writes session options — conversations with messages are out of reach', async () => {
    const scope = makeScope('acct-fixe-e', 'space-fixe-e', 'pj-fixe-e')
    setActiveProject(activeProjectOf(scope))
    makeHarness(scope)
    const sessionOptionsChangeCalls: Array<unknown[]> = []
    const view = renderSurface(scope, {
      defaultPermissionMode: 'ask',
      enabledModes: [...ENABLED_ALL],
      // A messaged session's options live in the App-level map — the surface
      // may read the context slice but must never write it.
      sessionOptions: new Map([['sess-messaged', { permissionMode: 'allow-all' }]]),
      onSessionOptionsChange: (...args: unknown[]) => { sessionOptionsChangeCalls.push(args) },
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
    })
    fireEvent.click(screen.getByTestId('pick-allow-all'))
    // The default moves — the sweep resets the draft (POO-565: with two base
    // modes the pick can no longer ALSO drop out of the list; the move alone
    // triggers the same sweep path).
    view.rerender(withProviders(createElement(Provider, { value: {
      defaultPermissionMode: 'allow-all',
      enabledModes: ['ask', 'allow-all'],
      sessionOptions: new Map([['sess-messaged', { permissionMode: 'allow-all' }]]),
      onSessionOptionsChange: (...args: unknown[]) => { sessionOptionsChangeCalls.push(args) },
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
    } }, createElement(
      ProjectConversationEmptyState,
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectName: scope.projectName,
        viewerRole: scope.viewerRole,
        enterpriseId: scope.enterpriseId,
      },
    ))))
    expect(badgeMode()).toBe('allow-all')
    // The sweep reset the DRAFT only — zero session-option writes.
    expect(sessionOptionsChangeCalls).toHaveLength(0)
    view.unmount()
  })

  it('(d) the FIRST defaults load never resets a pick made during the load window; a re-delivered list does not either', async () => {
    const scope = makeScope('acct-fixe-f', 'space-fixe-f', 'pj-fixe-f')
    setActiveProject(activeProjectOf(scope))
    const { createOptions } = makeHarness(scope)
    // AppShell pre-load shape: default still undefined, the two-mode shared
    // default list.
    const base: SurfaceContext = {
      defaultPermissionMode: undefined,
      enabledModes: ['ask', 'allow-all'],
      onCreateSession: async (_workspaceId, options) => {
        createOptions.push(options ?? {})
        return { id: 'session-f', productSpaceId: scope.productSpaceId, accountId: scope.accountId, projectId: scope.projectId }
      },
      onSendMessage: () => {},
    }
    const view = renderSurface(scope, base)
    expect(badgeMode()).toBe(DEFAULT_PERMISSION_MODE)
    fireEvent.click(screen.getByTestId('pick-allow-all'))

    // The load resolves (undefined → value): the pre-load pick must SURVIVE.
    view.rerender(withProviders(createElement(Provider, { value: { ...base, defaultPermissionMode: 'ask', enabledModes: ['ask', 'allow-all'] } }, createElement(
      ProjectConversationEmptyState,
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectName: scope.projectName,
        viewerRole: scope.viewerRole,
        enterpriseId: scope.enterpriseId,
      },
    ))))
    expect(badgeMode()).toBe('allow-all')
    // A re-delivered list with the same CONTENTS (new array identity) is not
    // a change: the pick still stands.
    view.rerender(withProviders(createElement(Provider, { value: { ...base, defaultPermissionMode: 'ask', enabledModes: ['ask', 'allow-all'] } }, createElement(
      ProjectConversationEmptyState,
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectName: scope.projectName,
        viewerRole: scope.viewerRole,
        enterpriseId: scope.enterpriseId,
      },
    ))))
    expect(badgeMode()).toBe('allow-all')
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createOptions).toHaveLength(1))
    expect(createOptions[0]!.permissionMode).toBe('allow-all')
  })

  it('(d) switching spaces does not reset another space\'s parked pick', async () => {
    const scope = makeScope('acct-fixe-g', 'space-fixe-g1', 'pj-fixe-g')
    setActiveProject(activeProjectOf(scope))
    makeHarness(scope)
    const createOptions: Array<Record<string, unknown>> = []
    const base: SurfaceContext = {
      defaultPermissionMode: undefined,
      enabledModes: ['ask', 'allow-all'],
      onCreateSession: async (_workspaceId, options) => {
        createOptions.push(options ?? {})
        return { id: 'session-g', productSpaceId: scope.productSpaceId, accountId: scope.accountId, projectId: scope.projectId }
      },
      onSendMessage: () => {},
    }
    // Space 1, defaults not loaded yet: the user parks an explicit pick.
    const first = renderSurface(scope, base)
    fireEvent.click(screen.getByTestId('pick-allow-all'))
    expect(badgeMode()).toBe('allow-all')
    first.unmount()

    // Switch to ANOTHER space (this scope has no project there): a fresh
    // draft keys the surface, and the new workspace's defaults load — the
    // OTHER space's parked pick must not be swept by any of it.
    const other = renderSurface(scope, { ...base, defaultPermissionMode: 'ask', enabledModes: ['ask', 'allow-all'] }, 'space-fixe-g2')
    expect(badgeMode()).toBe('ask') // fresh draft → follows the loaded default
    other.unmount()

    // Back to the first space's empty state: the pick survived the round trip.
    setActiveProject(activeProjectOf(scope))
    renderSurface(scope, { ...base, defaultPermissionMode: 'ask', enabledModes: ['ask', 'allow-all'] })
    expect(badgeMode()).toBe('allow-all')
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createOptions).toHaveLength(1))
    expect(createOptions[0]!.permissionMode).toBe('allow-all')
  })

  it('an unchanged default and a still-cyclable pick survive unrelated rerenders', async () => {
    const scope = makeScope('acct-fixe-h', 'space-fixe-h', 'pj-fixe-h')
    setActiveProject(activeProjectOf(scope))
    const { createOptions } = makeHarness(scope)
    const base: SurfaceContext = {
      defaultPermissionMode: 'ask',
      enabledModes: [...ENABLED_ALL],
      onCreateSession: async (_workspaceId, options) => {
        createOptions.push(options ?? {})
        return { id: 'session-h', productSpaceId: scope.productSpaceId, accountId: scope.accountId, projectId: scope.projectId }
      },
      onSendMessage: () => {},
    }
    const view = renderSurface(scope, base)
    fireEvent.click(screen.getByTestId('pick-allow-all'))
    // Unrelated re-render (fresh context identity, same values): no reset.
    view.rerender(withProviders(createElement(Provider, { value: { defaultPermissionMode: 'ask', enabledModes: ['ask', 'allow-all'], onCreateSession: base.onCreateSession, onSendMessage: base.onSendMessage } }, createElement(
      ProjectConversationEmptyState,
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectName: scope.projectName,
        viewerRole: scope.viewerRole,
        enterpriseId: scope.enterpriseId,
      },
    ))))
    expect(badgeMode()).toBe('allow-all')
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createOptions).toHaveLength(1))
    expect(createOptions[0]!.permissionMode).toBe('allow-all')
  })

  it('(d) a pick made during a RELOAD window survives the re-landed default, then follows the next real default move', async () => {
    // fix-F E-1: the pick must stamp syncedDefaultPermissionMode with the
    // IN-FLUX default (undefined) — otherwise the stamp from the PREVIOUS
    // load stays stale and the sweep reads the re-landed default as "moved
    // since sync", wiping a pick the user just made.
    const scope = makeScope('acct-fixe-i', 'space-fixe-i', 'pj-fixe-i')
    setActiveProject(activeProjectOf(scope))
    makeHarness(scope)
    const surface = (context: SurfaceContext) => createElement(Provider, { value: context }, createElement(
      ProjectConversationEmptyState,
      {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectName: scope.projectName,
        viewerRole: scope.viewerRole,
        enterpriseId: scope.enterpriseId,
      },
    ))
    // POO-565: with two base modes the original three-distinct-value sequence
    // (default ≠ pick ≠ stale stamp) is unrepresentable; the closest reachable
    // sequence still pins the in-flux stamp discipline.
    // Step 1: defaults loaded once ('ask') — the draft's sync stamp is 'ask'.
    const view = renderSurface(scope, { defaultPermissionMode: 'ask', enabledModes: [...ENABLED_ALL], onCreateSession: async () => ({ id: 'x' }), onSendMessage: () => {} })
    expect(badgeMode()).toBe('ask')

    // Step 2: the defaults RELOAD — defaultPermissionMode passes through the
    // undefined window, and the user picks 'allow-all' DURING it.
    view.rerender(withProviders(surface({ defaultPermissionMode: undefined, enabledModes: [...ENABLED_ALL], onCreateSession: async () => ({ id: 'x' }), onSendMessage: () => {} })))
    fireEvent.click(screen.getByTestId('pick-allow-all'))
    expect(badgeMode()).toBe('allow-all')

    // Step 3: the reload lands on a default EQUAL to the pick: the pick stands
    // (the sweep never fires when the draft already follows the default).
    view.rerender(withProviders(surface({ defaultPermissionMode: 'allow-all', enabledModes: [...ENABLED_ALL], onCreateSession: async () => ({ id: 'x' }), onSendMessage: () => {} })))
    expect(badgeMode()).toBe('allow-all')

    // Step 4: a REAL default move afterwards wipes it — the draft follows.
    view.rerender(withProviders(surface({ defaultPermissionMode: 'ask', enabledModes: [...ENABLED_ALL], onCreateSession: async () => ({ id: 'x' }), onSendMessage: () => {} })))
    expect(badgeMode()).toBe('ask')
  })
})
