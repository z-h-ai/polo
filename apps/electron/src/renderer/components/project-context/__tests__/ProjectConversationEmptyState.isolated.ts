import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'

// POO-221 D2: ProjectContextTabs now pulls PanelHeaderCenterButton, whose
// @polo-ai/ui barrel transitively imports pdfjs (Vite's ?url pipeline) and
// Sentry — stub both at the module edge like the composer harnesses do.
// Module-load only: no assertion below is affected.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, resolvedMode: 'light' }),
}))
// POO-261 C4: the mounted facts pane registers its compact detail through the
// dismissible-layer bridge; the harness swaps in the inert hook (same trick
// as ProjectSkillHistoryDrawer.isolated — the bridge dispatch itself is
// covered by the App-level provider).
mock.module('@/context/DismissibleLayerContext', () => ({
  useRegisterDismissibleLayer: () => {},
}))

/**
 * POO-196 R3 (adjudication D15 C-UI, D14; UB2 U11): the project conversation
 * empty state. Entering a project with no history is ZERO-WRITE — the session
 * row is created only by the user's FIRST explicit send through the trusted
 * onCreateSession→onSendMessage path, and only after the created session's
 * committed scope re-matches this project. A failed create keeps the state
 * and never rebuilds a session behind the user's back; the members entry
 * here is the SAME panel host ChatPage uses.
 *
 * UB2 (U11): the composer's send is now gated by the SHARED entry
 * transaction state (atoms/project-entry) — a send while an entry is in
 * flight is refused INSIDE the composer (no session creation, no draft
 * clear), records one contentless notice marker, and the persistent notice
 * above the composer walks through 等待 → 落地请发送 guidance. The marker is
 * consumed by the accepted first send.
 */

// The FreeFormInput stand-in mirrors the REAL composer contract this test
// exercises: the submit path runs props.submitGate() FIRST and only then
// hands off to onSubmit; gateNotice renders as the persistent notice above
// the input; typing flows through props.onInputChange.
// UB4 (U5/U13): the stand-in also exposes the composer handle (focus spy —
// the onboarding panel close must refocus the input) and the projectComposer
// presentation flag so the host wiring is observable.
let composerFocusCalls = 0
mock.module('@/components/app-shell/input/FreeFormInput', () => ({
  FreeFormInput: (props: {
    onSubmit?: (message: string) => void
    inputValue?: string
    onInputChange?: (value: string) => void
    submitGate?: () => boolean
    gateNotice?: string | null
    inputRef?: { current: unknown }
    projectComposer?: boolean
    placeholder?: string
    permissionMode?: string
    onPermissionModeChange?: (mode: 'safe' | 'ask' | 'allow-all') => void
    onFocusChange?: (focused: boolean) => void
    toolbarLeadingSlot?: ReactElement
    promptTemplates?: ReadonlyArray<{ name: string }>
    onCreatePrompt?: () => void
    // P1-2: the landing composer's bare-@ shelf feed and the faces'
    // 查看全部资料 exit — observable as raw wiring.
    projectAssetMention?: { listDefault?: () => unknown }
    onOpenProjectFilesView?: () => void
  }) => {
    // Populate the handle the way the real RichTextInput would.
    if (props.inputRef && typeof props.inputRef === 'object') {
      ;(props.inputRef as { current: unknown }).current = {
        focus: () => { composerFocusCalls += 1 },
      }
    }
    return createElement('div', {
      'data-testid': 'empty-state-composer',
      'data-project-composer': String(Boolean(props.projectComposer)),
      'data-permission-mode': props.permissionMode ?? '',
      // P2-3: the prompt surfaces ride the same props as the conversation
      // composer — observable here as raw data.
      'data-prompt-templates': props.promptTemplates
        ? props.promptTemplates.map(prompt => prompt.name).join('|')
        : '',
      'data-has-create-prompt': props.onCreatePrompt ? 'true' : 'false',
      // P1-2: the shelf feed is wired iff a listDefault came through.
      'data-list-default-wired': props.projectAssetMention?.listDefault ? 'true' : 'false',
    },
      props.gateNotice
        ? createElement('div', { 'data-testid': 'project-entry-send-notice', role: 'status' }, props.gateNotice)
        : null,
      props.toolbarLeadingSlot ?? null,
      !props.toolbarLeadingSlot && props.onPermissionModeChange
        ? createElement('button', {
            type: 'button',
            'data-testid': 'compact-permission-mode-trigger',
            onClick: () => props.onPermissionModeChange?.('allow-all'),
          }, props.permissionMode ?? '')
        : null,
      createElement('button', {
        type: 'button',
        'data-testid': 'empty-state-type',
        onClick: () => props.onInputChange?.('拦截前的原始草稿'),
      }),
      createElement('button', {
        type: 'button',
        'data-testid': 'empty-state-open-files-view',
        onClick: () => props.onOpenProjectFilesView?.(),
      }),
      createElement('button', {
        type: 'button',
        'data-testid': 'empty-state-focus',
        onClick: () => props.onFocusChange?.(true),
      }),
      createElement('button', {
        type: 'button',
        'data-testid': 'empty-state-send',
        'data-value': props.inputValue ?? '',
        onClick: () => {
          if (props.submitGate && !props.submitGate()) return
          props.onSubmit?.('hello project')
        },
      }),
    )
  },
}))

// Not exercised here (it mounts only on 文件/事实 tab flips) and its module
// graph pulls Vite-only assets — keep the harness lean and bun-safe.
// POO-261: ProjectPinPane is deleted; the facts placeholder is lightweight
// and renders as the real component.
mock.module('@/components/project-context/ProjectFileLibrary', () => ({
  ProjectFileLibrary: () => createElement('div', { 'data-testid': 'pc-library' }),
}))
// Same substitution the panel isolated test applies: style tokens only.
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

// Routing is observed, not executed, in this harness.
const navigatedTo: string[] = []
mock.module('@/lib/navigate', () => ({
  TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated',
  routes: { view: { allSessions: (id: string) => `session:${id}` } },
  navigate: (route: string) => {
    navigatedTo.push(route)
  },
}))

GlobalRegistrator.register()
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { getRuntimeEnvironment: () => 'electron' },
})
setupI18n()

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { AppShellProvider } = await import('@/context/AppShellContext')
// POO-301: the corner 返回首页 button (ProjectTabHomeButton) reads TabShell —
// useTabShell throws without a provider, and the real App mounts one above
// AppShell. The host that exercises host='panel' wraps the surface in a
// double whose only live member is activateHome (the click contract).
const { TabShellContext } = await import('@/context/TabShellContext')
type TabShellContextValue = import('@/context/TabShellContext').TabShellContextValue
const { POLO_TAB } = await import('../../../../shared/tab-browser-types')
// POO-221 D2: the empty state registers view.projectContextBack (needs the
// action registry) and renders the header view buttons whose tooltips need
// the @polo-ai/ui TooltipProvider — the real App mounts both above this
// surface.
const { ActionRegistryProvider, useAction } = await import('@/actions')
const { isSessionsNavigation } = await import('../../../../shared/types')
type NavigationState = import('../../../../shared/types').NavigationState
const { TooltipProvider } = await import('@polo-ai/ui')
// FIX4: the pane tree touches the module-level project-context list caches —
// reset both families before every case (same seam the hook suites use).
const { __resetProjectListCachesForTests } = await import('../useProjectAssets')
const { __resetProjectFactsCacheForTests } = await import('../useProjectFacts')
const { ProjectConversationEmptyState } = await import('../ProjectConversationEmptyState')
const { setActiveProject } = await import('@/components/projects/projects-bus')
const { ProductSpaceProvider } = await import('@/context/ProductSpaceContext')
const { createProductSpaceContextKey } = await import('@/lib/product-space-storage')
const atoms = await import('@/atoms/project-entry')
const { projectEntryAtom, projectEntrySendNoticesAtom, projectOnboardingIntentAtom, projectEmptyPrefillAtom, emptyDraftKey, PROJECT_ENTRY_IDLE } = atoms
type ProjectEntryState = import('@/atoms/project-entry').ProjectEntryState
type ProjectOnboardingIntent = import('@/atoms/project-entry').ProjectOnboardingIntent

const SCOPE = {
  accountId: 'account-1',
  workspaceId: 'ws-1',
  productSpaceId: 'space-1',
  projectName: '华东区销售资料库',
  viewerRole: 'owner' as const,
  enterpriseId: 'ent-1',
}

/** POO-205: the surface binds to the ENTERED project — the active-project
 * bus, stamped to this account + committed org space. */
const ACTIVE_PROJECT = {
  accountId: SCOPE.accountId,
  organizationProductSpaceId: SCOPE.productSpaceId,
  organizationEnterpriseId: SCOPE.enterpriseId,
  projectId: 'pj-1',
  name: SCOPE.projectName,
  myRole: SCOPE.viewerRole,
}

const jotaiStore = getDefaultStore()

function setEntryState(state: ProjectEntryState) {
  jotaiStore.set(projectEntryAtom, state)
}

interface EmptyStateHarness {
  createCalls: number
  sendCalls: number
  prefetchCalls: number
}

/** POO-415: the compute-selection warm-up stub's behavior, swapped per test
 * (default: the resolved no-scope answer — most cases don't care). */
let adminPrefetchImpl: () => Promise<{ prefetched: boolean; reason?: string }> = async () =>
  ({ prefetched: false, reason: 'no-scope' })

/** Installs the pm transport stubs and hands back the per-test counters the
 * test's own context closure increments. POO-205 contract: the roster reads
 * the PROJECT members (pm:listProjectMembers); the 添加成员 page reads the
 * ORGANIZATION roster (pm:listOrganizationColleagues) — no invitations. */
function makeHarness(options: { viewerRole?: 'owner' | 'manager' | 'member' } = {}): EmptyStateHarness {
  const calls: EmptyStateHarness = { createCalls: 0, sendCalls: 0, prefetchCalls: 0 }
  const viewerRole = options.viewerRole ?? SCOPE.viewerRole
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pmListProjectMembers: async () => ({
        contractVersion: 'poo205-contract-r1',
        projectId: ACTIVE_PROJECT.projectId,
        members: [
          { accountId: SCOPE.accountId, displayName: '李明', role: viewerRole, createdAt: '2026-11-08T00:00:00.000Z' },
        ],
      }),
      // UB4 (U5): the 添加成员 selection page read (the auto-open and the
      // invite card both land here — reads only, never a member write).
      pmListOrganizationColleagues: async () => ({
        contractVersion: 'poo205-contract-r1',
        organizationEnterpriseId: SCOPE.enterpriseId,
        colleagues: [
          { accountId: 'c-1', displayName: '赵强', organizationRole: 'member' },
          { accountId: 'c-2', displayName: '钱敏', organizationRole: 'member' },
        ],
      }),
      pcSearchAssets: async () => [],
      // POO-415: the landing warm-up RPC — counted so the mount contract is
      // observable; the surface itself must never await the result.
      adminPrefetchComputeSelection: async () => {
        calls.prefetchCalls += 1
        return adminPrefetchImpl()
      },
      // P2-3: the landing page reads the SHARED prompt directory atom (same
      // cache as the conversation composer) — one prompt rides the stub.
      ppromptList: async () => ({
        contractVersion: 1,
        projectId: ACTIVE_PROJECT.projectId,
        revision: 'r-landing',
        canReview: false,
        prompts: [{
          id: 'p-landing-1',
          projectId: ACTIVE_PROJECT.projectId,
          name: '整理本周周报',
          description: '把本周会话与文件整理成周报',
          body: '正文 $ARGUMENTS',
          checksum: 'c'.repeat(64),
          version: 1,
          createdByAccountId: SCOPE.accountId,
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
          canDirectEdit: true,
          canDelete: true,
          pendingProposalCount: 0,
        }],
      }),
    },
  })
  return calls
}

/** The provider narrowed to the slice this harness supplies; the full
 * AppShellContextType graph is exactly what these tests must NOT need. */
const Provider = AppShellProvider as unknown as (
  props: { children?: ReactElement; value?: unknown },
) => ReactElement
const RegistryProvider = ActionRegistryProvider as unknown as (
  props: { children?: ReactElement },
) => ReactElement
const TooltipWrapper = TooltipProvider as unknown as (
  props: { children?: ReactElement },
) => ReactElement

/** POO-221: every mount wraps the surface in the action registry (the
 * view.projectContextBack registration) and the Tooltip provider (the header
 * view buttons) — both exist above this surface in the real App tree. */
function withProviders(child: ReactElement) {
  return createElement(RegistryProvider, {}, createElement(TooltipWrapper, {}, createElement(
    I18nextProvider,
    { i18n },
    child,
  )))
}

/** TabShell double for the corner-home host tests — only `activateHome` is
 * live (the click contract); every other member is inert. */
let activateHomeCalls = 0
function tabShellDouble(): TabShellContextValue {
  activateHomeCalls = 0
  return {
    installedApps: [],
    openTabs: [POLO_TAB],
    activeTab: POLO_TAB,
    activeTabId: POLO_TAB.id,
    isReady: true,
    activeWebAppNavigation: null,
    webAppPartition: null,
    activateHome: () => { activateHomeCalls += 1 },
    activateTab: () => {},
    reactivateTab: () => {},
    openApp: () => {},
    installApp: async () => {},
    closeTab: () => {},
    reorderTabs: () => {},
    removeApp: async () => {},
    updateTabInfo: () => {},
    registerWebAppNavigation: () => {},
  }
}

/** POO-393 fix2 (U3): a shell whose ACTIVE tab hosts THIS scope's project —
 * the shape TabShellProvider publishes when the landing page is open inside a
 * project tab. `activeType: 'polo'` yields the反例 shell (matching id, active
 * tab NOT a project) for the gate test. */
const PROJECT_TAB_ID = 'project-pj-1'
function projectTabShellDouble(activeType: 'project' | 'polo' = 'project'): TabShellContextValue {
  const projectTab: import('../../../../shared/tab-browser-types').TabInstance = {
    id: PROJECT_TAB_ID,
    appId: PROJECT_TAB_ID,
    type: 'project',
    title: SCOPE.projectName,
    project: {
      projectId: ACTIVE_PROJECT.projectId,
      name: SCOPE.projectName,
      organizationProductSpaceId: SCOPE.productSpaceId,
      myRole: 'owner',
    },
  }
  const activeTab = activeType === 'project' ? projectTab : POLO_TAB
  return {
    installedApps: [],
    openTabs: [projectTab, POLO_TAB],
    activeTab,
    activeTabId: activeTab.id,
    isReady: true,
    activeWebAppNavigation: null,
    webAppPartition: null,
    activateHome: () => {},
    activateTab: () => {},
    reactivateTab: () => {},
    openApp: () => {},
    installApp: async () => {},
    closeTab: () => {},
    reorderTabs: () => {},
    removeApp: async () => {},
    updateTabInfo: () => {},
    registerWebAppNavigation: () => {},
  }
}

function renderEmptyState(contextValue: Record<string, unknown>, options: { tabShell?: boolean | TabShellContextValue } = {}) {
  const surface = createElement(Provider, { value: contextValue }, createElement(
    ProjectConversationEmptyState,
    { ...SCOPE },
  ))
  const shellValue = typeof options.tabShell === 'object'
    ? options.tabShell
    : (options.tabShell ? tabShellDouble() : null)
  return render(withProviders(
    shellValue
      ? createElement(TabShellContext.Provider, { value: shellValue }, surface)
      : surface,
  ))
}

beforeEach(async () => {
  __resetProjectListCachesForTests()
  __resetProjectFactsCacheForTests()
  // POO-383 U4: the members roster lives in the module-level shared store —
  // per-file isolation resets it between cases.
  const { resetProjectMembersStoreForTests } = await import('../project-members-store')
  const { resetProjectSigninStateForTests } = await import('../project-signin-state')
  resetProjectMembersStoreForTests()
  resetProjectSigninStateForTests()
  await i18n.changeLanguage('zh-Hans')
  navigatedTo.length = 0
  composerFocusCalls = 0
  adminPrefetchImpl = async () => ({ prefetched: false, reason: 'no-scope' })
  setActiveProject(ACTIVE_PROJECT)
  setEntryState(PROJECT_ENTRY_IDLE)
  jotaiStore.set(projectEntrySendNoticesAtom, [])
  jotaiStore.set(projectOnboardingIntentAtom, null)
  jotaiStore.set(projectEmptyPrefillAtom, null)
})

afterEach(() => {
  setActiveProject(null)
  cleanup()
})

describe('ProjectConversationEmptyState (POO-196 R3 D14/D15)', () => {
  it('entering renders the real conversation layout with ZERO session creation', () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)

    expect(screen.getByTestId('project-entry-empty')).toBeTruthy()
    // POO-221 D2: desktop shows the 文件/置顶 icon cluster in the header; the
    // tab strip is the compact selector now.
    expect(screen.getByTestId('pc-view-buttons')).toBeTruthy()
    expect(screen.queryByTestId('pc-tabs')).toBeNull()
    // The members entry lives in the header (P9) — the same host as ChatPage.
    expect(screen.getByTestId('pc-members-button')).toBeTruthy()
    expect(screen.getByTestId('empty-state-send')).toBeTruthy()
  })

  // P2-3 — the landing composer carries the SAME prompt surfaces as the
  // conversation composer: the `/` panel group + 「+」 fourth row light up,
  // and 「新建常用提示词…」 hands off to the shell's prompts view.
  it('the landing composer receives promptTemplates and the create-prompt handoff (P2-3)', async () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)

    // The prompt directory rides the shared atom — wait for its first load.
    const composer = await waitFor(() => {
      const element = screen.getByTestId('empty-state-composer')
      expect(element.getAttribute('data-prompt-templates')).toContain('整理本周周报')
      return element
    })
    expect(composer.getAttribute('data-has-create-prompt')).toBe('true')
  })

  // P1-2 — the landing composer is wired like the conversation composer: the
  // bare-@ shelf feed (same scope triple, active view) and the faces'
  // 查看全部资料 exit lands on THIS surface's own files view.
  it('the landing composer gets the shelf listDefault and a working 查看全部资料 exit (P1-2)', async () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)

    const composer = await waitFor(() => {
      const element = screen.getByTestId('empty-state-composer')
      expect(element.getAttribute('data-list-default-wired')).toBe('true')
      return element
    })
    expect(composer).toBeTruthy()

    // The exit switches THIS surface to the files view (library pane visible).
    expect(screen.queryByTestId('pc-library')).toBeNull()
    fireEvent.click(screen.getByTestId('empty-state-open-files-view'))
    expect(screen.getByTestId('pc-library')).toBeTruthy()
  })

  it('POO-221 D2: a compact host keeps the pc-tabs strip and gets NO header icon cluster', () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: true,
    }
    renderEmptyState(contextValue)

    expect(screen.getByTestId('pc-tabs')).toBeTruthy()
    expect(screen.queryByTestId('pc-view-buttons')).toBeNull()
    expect(screen.getByTestId('pc-members-button')).toBeTruthy()
  })

  it('FX3 (P2-6) / POO-249 PROJ-UI-10 + POO-398 规则 03/08: overlay host mounts chat-session-list-toggle (「打开左侧栏」, NO hover preview) with 1-click restore', () => {
    makeHarness()
    const restoreCalls: number[] = []
    const toggleCalls: number[] = []
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isSessionListOverlayMode: true,
      isSessionListOverlayOpen: false,
      onToggleSessionListOverlay: () => { toggleCalls.push(1) },
      onRestoreSessionList: () => { restoreCalls.push(1) },
    }
    const view = renderEmptyState(contextValue)

    const toggle = screen.getByTestId('chat-session-list-toggle')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('打开左侧栏')
    // POO-398 规则 03: NO hover preview — hovering must not summon the overlay.
    fireEvent.mouseEnter(toggle)
    fireEvent.mouseLeave(toggle)
    expect(restoreCalls).toHaveLength(0)
    expect(toggleCalls).toHaveLength(0)
    fireEvent.click(toggle)
    expect(restoreCalls).toHaveLength(1)
    expect(toggleCalls).toHaveLength(0)

    // Fallback when onRestoreSessionList is not supplied.
    view.unmount()
    renderEmptyState({
      ...contextValue,
      onRestoreSessionList: undefined,
    })
    fireEvent.click(screen.getByTestId('chat-session-list-toggle'))
    expect(toggleCalls).toHaveLength(1)
  })

  it('POO-249 PROJ-UI-08: Focus Mode retired — header always renders on desktop and compact hosts', () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    const view = renderEmptyState(contextValue)
    expect(screen.getByTestId('pc-members-button')).toBeTruthy()
    expect(screen.getByTestId('pc-view-buttons')).toBeTruthy()
    expect(screen.queryByTestId('chat-focus-toggle')).toBeNull()
    expect(screen.getByTestId('empty-state-composer')).toBeTruthy()

    view.unmount()

    renderEmptyState({ ...contextValue, isCompactMode: true })
    expect(screen.getByTestId('pc-members-button')).toBeTruthy()
    expect(screen.queryByTestId('chat-focus-toggle')).toBeNull()
  })

  it('the FIRST explicit send creates exactly one session and delivers the message through the trusted path', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        return { id: 'session-1', productSpaceId: SCOPE.productSpaceId, accountId: SCOPE.accountId, projectId: ACTIVE_PROJECT.projectId }
      },
      onSendMessage: () => {
        calls.sendCalls += 1
      },
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)

    expect(calls.createCalls).toBe(0)
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(calls.createCalls).toBe(1))
    expect(navigatedTo).toEqual(['session:session-1'])
    // POO-415: the session is registered and loaded before navigation, so the
    // first send fires immediately after navigate() — no fixed handoff delay.
    // POO-415 review: asserted DIRECTLY (no waitFor) — the send must already
    // have happened by the time the create receipt was observed; a timer-
    // based handoff would leave sendCalls at 0 here and the waitFor would
    // paper over it.
    expect(calls.sendCalls).toBe(1)
  })

  it('a failed create sends NOTHING and the next send retries the create (never fabricates a session)', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        throw new Error('fixture create failed')
      },
      onSendMessage: () => {
        calls.sendCalls += 1
      },
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)

    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(calls.createCalls).toBe(1))
    expect(navigatedTo).toEqual([])
    expect(calls.sendCalls).toBe(0)

    // The user retries; the second attempt is a NEW create (no phantom row).
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(calls.createCalls).toBe(2))
    expect(calls.sendCalls).toBe(0)
  })

  it('a session whose committed scope does not match this project is never sent into', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        return { id: 'session-2', productSpaceId: 'space-OTHER', accountId: SCOPE.accountId, projectId: ACTIVE_PROJECT.projectId }
      },
      onSendMessage: () => {
        calls.sendCalls += 1
      },
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)

    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(calls.createCalls).toBe(1))
    // The scope fence refuses the send even though the create "succeeded".
    await waitFor(() => expect(screen.getByTestId('project-entry-empty')).toBeTruthy())
    expect(navigatedTo).toEqual([])
    expect(calls.sendCalls).toBe(0)
  })
})

/**
 * POO-393 U2 (supersedes the POO-301 corner-host tests): the corner 返回首页
 * button is RETIRED — the landing header never renders one, whatever a stale
 * shell publishes, and the project LANDING page still renders NO top-right ×
 * (PanelSlot injects null into rightSidebarButton for a project tab's single
 * panel). The landing title stays the bare project name (no breadcrumb
 * prefix).
 */
describe('ProjectConversationEmptyState 头部簇 (POO-393 U2)', () => {
  it('无 ×：单面板项目页签的落地头没有任何关闭钮', () => {
    makeHarness()
    renderEmptyState({
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    })

    expect(document.querySelector(`[aria-label="${String(i18n.t('common.close'))}"]`)).toBeNull()
    // Members entry and bare project name unchanged.
    expect(screen.getByTestId('pc-members-button')).toBeTruthy()
    expect(screen.queryByTestId('panel-header-title-prefix')).toBeNull()
    expect(screen.getByText(SCOPE.projectName)).toBeTruthy()
  })

  it('角钮彻底退役：宿主上下文再发布 corner 宿主也不渲染 project-home-button', () => {
    makeHarness()
    renderEmptyState({
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      // POO-393 U2: the field itself is gone from the context contract; a
      // stale shell that still publishes it must change nothing here.
      projectCornerHomeHost: 'panel',
    }, { tabShell: true })

    expect(screen.queryByTestId('project-home-button')).toBeNull()
    expect(document.querySelectorAll(`[aria-label="${String(i18n.t('projectTab.returnHome'))}"]`).length).toBe(0)
    expect(activateHomeCalls).toBe(0)
  })
})

/**
 * POO-327: the「返回对话」arrow on the LANDING page. Entering the 文件 view
 * from「开始项目对话」shows the arrow leading the start cluster; clicking it
 * lands back on the landing view (projectTab → messages, same state the
 * 文件 icon toggle and Esc reach). The conversation view itself shows no
 * arrow. POO-393 U2: the corner button that once followed the arrow is
 * retired — the cluster is arrow → (toggle).
 */
describe('ProjectConversationEmptyState 返回对话箭头 (POO-327)', () => {
  const BASE_CONTEXT_VALUE = {
    onCreateSession: async () => ({ id: 'x' }),
    onSendMessage: () => {},
    filePreview: null,
    filePreviewVisible: false,
  }

  it('落地（对话）视图没有箭头；进文件视图出现箭头（aria=projectContext.backToChat），点击回到落地视图', () => {
    makeHarness()
    renderEmptyState({ ...BASE_CONTEXT_VALUE })

    // Landing view: no arrow.
    expect(screen.queryByTestId('pc-back-to-chat')).toBeNull()

    // Enter the files view → the arrow leads the start cluster.
    fireEvent.click(screen.getByTestId('pc-tab-files'))
    const back = screen.getByTestId('pc-back-to-chat')
    expect(back.getAttribute('aria-label')).toBe(String(i18n.t('projectContext.backToChat')))

    // Click → back to the landing view: the arrow is gone, the 文件 icon
    // unpresses, and the landing content (composer) is visible again.
    fireEvent.click(back)
    expect(screen.queryByTestId('pc-back-to-chat')).toBeNull()
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByTestId('empty-state-composer').closest('.hidden')).toBeNull()
  })

  it('POO-393 U2：进文件视图后顺序 = 返回对话箭头 → 会话列表开关（角钮已退役）', () => {
    makeHarness()
    renderEmptyState({
      ...BASE_CONTEXT_VALUE,
      isSessionListOverlayMode: true,
      isSessionListOverlayOpen: false,
    })

    fireEvent.click(screen.getByTestId('pc-tab-files'))

    const cluster = (screen.getByTestId('pc-back-to-chat').parentElement) as HTMLElement
    expect(Array.from(cluster.children).map(child => (child as HTMLElement).getAttribute('data-testid')))
      .toEqual(['pc-back-to-chat', 'chat-session-list-toggle'])
  })
})

/**
 * POO-393 fix2 (U3): re-clicking the ACTIVE project tab from the LANDING
 * page's 文件 view. ChatPage owns the TAB_REACTIVATED listener for the
 * with-session path; the landing page (ProjectConversationEmptyState) owns
 * its own projectTab state and needed the same listener — the real-device
 * walkthrough found the files page refusing to collapse on the re-click.
 * Same semantics as ChatPage: back to the conversation starting point
 * (projectTab → messages), the landing draft (module map, never unmounted)
 * survives untouched.
 */
describe('ProjectConversationEmptyState 页签重激活 (POO-393 fix2 U3)', () => {
  const BASE_CONTEXT_VALUE = {
    onCreateSession: async () => ({ id: 'x' }),
    onSendMessage: () => {},
    filePreview: null,
    filePreviewVisible: false,
  }

  it('落地页打开文件页后点当前项目页签：回对话、文件页隐藏、草稿保留', async () => {
    makeHarness()
    const { TAB_REACTIVATED_EVENT } = await import('@/lib/navigate')
    renderEmptyState({ ...BASE_CONTEXT_VALUE }, { tabShell: projectTabShellDouble() })

    // Type a landing draft, then open the 文件 view.
    fireEvent.click(screen.getByTestId('empty-state-type'))
    fireEvent.click(screen.getByTestId('pc-tab-files'))
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('pc-library').closest('.hidden')).toBeNull()

    // Re-click the ACTIVE project tab → TAB_REACTIVATED broadcast
    // (detail.tabId = the shell's active project tab id).
    await act(async () => {
      window.dispatchEvent(new CustomEvent(TAB_REACTIVATED_EVENT, { detail: { tabId: PROJECT_TAB_ID } }))
    })

    // Files view collapses, the landing view (composer) is visible again…
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('false')
    // The library pane unmounts entirely off-messages (projectPaneVisible=false).
    expect(screen.queryByTestId('pc-library')).toBeNull()
    expect(screen.getByTestId('empty-state-composer').closest('.hidden')).toBeNull()
    // …and the draft survives byte for byte (POO-393 U3: back to the
    // starting point, never a draft clear).
    expect(screen.getByTestId('empty-state-send').getAttribute('data-value')).toBe('拦截前的原始草稿')
  })

  it('foreign tabId（别的项目页签）不动作：文件页保持打开', async () => {
    makeHarness()
    const { TAB_REACTIVATED_EVENT } = await import('@/lib/navigate')
    renderEmptyState({ ...BASE_CONTEXT_VALUE }, { tabShell: projectTabShellDouble() })

    fireEvent.click(screen.getByTestId('pc-tab-files'))
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('true')

    await act(async () => {
      window.dispatchEvent(new CustomEvent(TAB_REACTIVATED_EVENT, { detail: { tabId: 'project-some-other' } }))
    })

    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('pc-library').closest('.hidden')).toBeNull()
  })

  it('活动页签不是 project（匹配 id 的 polo 页签）不动作', async () => {
    makeHarness()
    const { TAB_REACTIVATED_EVENT } = await import('@/lib/navigate')
    renderEmptyState({ ...BASE_CONTEXT_VALUE }, { tabShell: projectTabShellDouble('polo') })

    fireEvent.click(screen.getByTestId('pc-tab-files'))
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('true')

    await act(async () => {
      window.dispatchEvent(new CustomEvent(TAB_REACTIVATED_EVENT, { detail: { tabId: POLO_TAB.id } }))
    })

    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('pc-library').closest('.hidden')).toBeNull()
  })
})

/**
 * UB2 (U11): the entry-in-flight composer gate over the SHARED state.
 */
describe('ProjectConversationEmptyState 发送准入 (U11)', () => {
  const switching: ProjectEntryState = {
    accountId: SCOPE.accountId,
    productSpaceId: SCOPE.productSpaceId,
    generation: 5,
    phase: 'switching',
    origin: 'home',
  }

  it('a send while an entry is in flight is refused with ZERO side effects and the draft is kept byte for byte', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        return { id: 'session-3', productSpaceId: SCOPE.productSpaceId, accountId: SCOPE.accountId, projectId: ACTIVE_PROJECT.projectId }
      },
      onSendMessage: () => {
        calls.sendCalls += 1
      },
      filePreview: null,
      filePreviewVisible: false,
    }
    setEntryState(switching)
    renderEmptyState(contextValue)

    // The waiting-time notice is persistent above the composer.
    const notice = screen.getByTestId('project-entry-send-notice')
    expect(notice.textContent).toContain((i18n.t('project.entry.sendBlocked') as string).slice(0, 6))

    fireEvent.click(screen.getByTestId('empty-state-type'))

    // The blocked attempt: gate refuses INSIDE the composer — no create, no
    // send, no navigation, and the draft text is untouched (the blocked
    // send re-renders through the notice-marker state, so data-value now
    // reflects the retained draft — a clear would surface here as '').
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(jotaiStore.get(projectEntrySendNoticesAtom).length).toBe(1))
    expect(calls.createCalls).toBe(0)
    expect(calls.sendCalls).toBe(0)
    expect(navigatedTo).toEqual([])
    expect(screen.getByTestId('empty-state-send').getAttribute('data-value')).toBe('拦截前的原始草稿')

    // The marker carries scope identity + generation, never message content.
    // POO-205 C3: the empty-state draft scope is per-PROJECT (the entered
    // active project rides the key).
    const marker = jotaiStore.get(projectEntrySendNoticesAtom)[0]!
    expect(marker).toEqual({
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      draftKey: emptyDraftKey(SCOPE.accountId, SCOPE.productSpaceId, ACTIVE_PROJECT.projectId),
      generation: 5,
    })
  })

  it('after the project lands (ready) the notice flips to 请点击发送 and the accepted send consumes the marker exactly once', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        return { id: 'session-4', productSpaceId: SCOPE.productSpaceId, accountId: SCOPE.accountId, projectId: ACTIVE_PROJECT.projectId }
      },
      onSendMessage: () => {
        calls.sendCalls += 1
      },
      filePreview: null,
      filePreviewVisible: false,
    }
    setEntryState(switching)
    renderEmptyState(contextValue)
    fireEvent.click(screen.getByTestId('empty-state-type'))
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(jotaiStore.get(projectEntrySendNoticesAtom).length).toBe(1))
    expect(calls.createCalls).toBe(0)

    // The entry lands: ready, same scope, same generation → guidance flips.
    setEntryState({ ...switching, phase: 'ready' })
    await waitFor(() => {
      const notice = screen.getByTestId('project-entry-send-notice')
      expect(notice.textContent).toContain((i18n.t('project.entry.sendReady') as string).slice(0, 5))
    })

    // The user's ONE explicit send now goes through: exactly one create and
    // one send, and the marker is consumed.
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(calls.createCalls).toBe(1))
    await waitFor(() => expect(calls.sendCalls).toBe(1))
    expect(navigatedTo).toEqual(['session:session-4'])
    await waitFor(() => expect(jotaiStore.get(projectEntrySendNoticesAtom)).toEqual([]))
    expect(calls.createCalls).toBe(1)
    expect(calls.sendCalls).toBe(1)
  })

  it('a landed ready state WITHOUT a recorded block shows no stale guidance', () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    setEntryState({ ...switching, phase: 'ready', generation: 5 })
    renderEmptyState(contextValue)
    expect(screen.queryByTestId('project-entry-send-notice')).toBeNull()
  })
})

/**
 * POO-249 (PROJ-UI-03 / PROJ-UI-07) + UB4 (U5): minimal project landing page
 * + compact members button + one-time onboarding auto-open.
 * The old large heading and 3 action cards are gone: only a single compact
 * hint line rides above the composer, with an inline 「邀请同事」 link for
 * invite-capable viewers (0 create / 0 send / 0 invite write). The recorded
 * onboarding intent is still consumed by THIS host exactly once — skip closes,
 * consumes and refocuses the composer; a member host never sees the inline
 * invite link or the auto-open.
 */
describe('ProjectConversationEmptyState 极简落地页 + 一次性拉人 (PROJ-UI-03/07 & U5)', () => {
  const ready: ProjectEntryState = {
    accountId: SCOPE.accountId,
    productSpaceId: SCOPE.productSpaceId,
    generation: 7,
    phase: 'ready',
    origin: 'create',
  }

  it('an inviting viewer sees the single-line compact hint with inline invite link (NO 3-card bar or heading); clicking invite opens directory with 0 writes; compact members button shows count only', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        return { id: 'x' }
      },
      onSendMessage: () => { calls.sendCalls += 1 },
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)

    // PROJ-UI-07: old heading and 3-card bar are removed.
    expect(screen.queryByTestId('project-entry-actions')).toBeNull()
    expect(screen.queryByTestId('project-entry-action-upload')).toBeNull()
    expect(screen.queryByTestId('project-entry-action-start')).toBeNull()
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull()

    // Single compact hint line with inline invite link for owner/manager.
    const hint = screen.getByTestId('project-entry-empty-hint')
    expect(hint.textContent).toContain(i18n.t('project.entry.compactHint') as string)
    expect(hint.textContent).toContain('·')
    const inviteBtn = screen.getByTestId('project-entry-action-invite')
    expect(inviteBtn.textContent).toBe(i18n.t('project.entry.inviteColleagues'))
    // The composer carries the project presentation flag (U13 threading).
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-project-composer')).toBe('true')

    // PROJ-UI-03: compact members button uses ghost style and renders numeric
    // count without the Chinese "成员" label or avatar stack.
    const membersBtn = screen.getByTestId('pc-members-button')
    expect(membersBtn.className).toContain('bg-transparent')
    expect(membersBtn.className).not.toContain('bg-background')
    expect(membersBtn.className).not.toContain('opacity-70')
    // Before roster resolves (totalActiveMembers === null): icon only, never fabricate 0.
    expect(membersBtn.textContent).toBe('')
    await waitFor(() => expect(membersBtn.textContent).toBe('1'))
    expect(membersBtn.textContent).not.toContain('成员')
    expect(membersBtn.querySelector('[data-user-id]')).toBeNull()

    // Inline invite link → the members panel opens straight on the 添加成员
    // selection page (never the overview), and NOTHING writes.
    fireEvent.click(inviteBtn)
    await waitFor(() => expect(screen.getByTestId('project-colleagues-page')).toBeTruthy())
    expect(screen.queryByTestId('project-members-roster')).toBeNull()
    expect(membersBtn.className).toContain('bg-accent/10')
    expect(membersBtn.className).toContain('text-accent')
    expect(calls.createCalls).toBe(0)
    expect(calls.sendCalls).toBe(0)
    expect(navigatedTo).toEqual([])

    // PROJ-UI-03: distinct members panel close button (PanelRightClose icon).
    const closeBtn = screen.getByTestId('project-members-close')
    expect(closeBtn).toBeTruthy()
    expect(closeBtn.querySelector('svg')?.getAttribute('class') ?? '').toContain('panel-right-close')
    fireEvent.click(closeBtn)
    await waitFor(() => expect(screen.queryByTestId('project-colleagues-page')).toBeNull())

    expect(calls.createCalls).toBe(0)
    expect(calls.sendCalls).toBe(0)
  })

  it('a member host sees the single-line compact hint with NO inline invite link, NO separator, and NO 3-card bar', () => {
    makeHarness({ viewerRole: 'member' })
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    render(withProviders(createElement(Provider, { value: contextValue }, createElement(
      ProjectConversationEmptyState,
      { ...SCOPE, viewerRole: 'member' as const },
    ))))
    expect(screen.queryByTestId('project-entry-actions')).toBeNull()
    expect(screen.queryByTestId('project-entry-action-invite')).toBeNull()
    expect(screen.queryByTestId('project-entry-action-upload')).toBeNull()
    expect(screen.queryByTestId('project-entry-action-start')).toBeNull()
    const hint = screen.getByTestId('project-entry-empty-hint')
    expect(hint.textContent).toBe(i18n.t('project.entry.compactHint'))
    expect(hint.textContent).not.toContain('·')
  })

  it('the recorded one-time intent auto-opens the 添加成员 page exactly once; skip consumes it and refocuses the composer', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        return { id: 'x' }
      },
      onSendMessage: () => { calls.sendCalls += 1 },
      filePreview: null,
      filePreviewVisible: false,
    }
    setEntryState(ready)
    const intent: ProjectOnboardingIntent = {
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      generation: 7,
    }
    jotaiStore.set(projectOnboardingIntentAtom, intent)
    const view = renderEmptyState(contextValue)

    // Auto-open lands directly on the selection page + the skip face.
    await waitFor(() => expect(screen.getByTestId('project-colleagues-page')).toBeTruthy())
    expect(screen.getByTestId('project-onboarding-skip')).toBeTruthy()
    expect(jotaiStore.get(projectOnboardingIntentAtom)).toBeNull()
    // Opening invited nobody, created nothing, sent nothing.
    expect(calls.createCalls).toBe(0)
    expect(calls.sendCalls).toBe(0)

    // Skip = close + consume + composer focus.
    fireEvent.click(screen.getByTestId('project-onboarding-skip'))
    await waitFor(() => expect(screen.queryByTestId('project-colleagues-page')).toBeNull())
    expect(composerFocusCalls).toBe(1)

    // A re-render (resize/return equivalent) never resurrects the offer.
    view.rerender(withProviders(createElement(Provider, { value: contextValue }, createElement(
      ProjectConversationEmptyState,
      { ...SCOPE },
    ))))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(screen.queryByTestId('project-colleagues-page')).toBeNull()
    expect(composerFocusCalls).toBe(1)
  })

  it('an entry still in flight does NOT consume the intent — only U3 ready does', async () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    setEntryState({ ...ready, phase: 'switching' })
    jotaiStore.set(projectOnboardingIntentAtom, {
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      generation: 7,
    })
    renderEmptyState(contextValue)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(screen.queryByTestId('project-colleagues-page')).toBeNull()
    expect(jotaiStore.get(projectOnboardingIntentAtom)).not.toBeNull()
  })

  it('an intent for ANOTHER project never opens this host', async () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    setEntryState({ ...ready, productSpaceId: 'space-OTHER' })
    jotaiStore.set(projectOnboardingIntentAtom, {
      accountId: SCOPE.accountId,
      productSpaceId: 'space-OTHER',
      generation: 9,
    })
    renderEmptyState(contextValue)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(screen.queryByTestId('project-colleagues-page')).toBeNull()
    expect(screen.queryByTestId('project-onboarding-skip')).toBeNull()
  })

  it('a member host never auto-opens even with intent + ready entry', async () => {
    makeHarness({ viewerRole: 'member' })
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    setEntryState(ready)
    jotaiStore.set(projectOnboardingIntentAtom, {
      accountId: SCOPE.accountId,
      productSpaceId: SCOPE.productSpaceId,
      generation: 7,
    })
    render(withProviders(createElement(Provider, { value: contextValue }, createElement(
      ProjectConversationEmptyState,
      { ...SCOPE, viewerRole: 'member' as const },
    ))))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(screen.queryByTestId('project-colleagues-page')).toBeNull()
    expect(screen.queryByTestId('project-onboarding-skip')).toBeNull()
  })

  it('desktop landing renders PermissionModeDropdown without dead goal-mode item and forwards chosen mode to onCreateSession', async () => {
    makeHarness()
    const createArgs: Array<{ workspaceId: string; options?: Record<string, unknown> }> = []
    const contextValue = {
      onCreateSession: async (workspaceId: string, options?: Record<string, unknown>) => {
        createArgs.push({ workspaceId, options })
        return {
          id: 'session-mode-desktop',
          accountId: SCOPE.accountId,
          productSpaceId: SCOPE.productSpaceId,
          projectId: ACTIVE_PROJECT.projectId,
        }
      },
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: false,
    }
    renderEmptyState(contextValue)

    const trigger = document.querySelector('[data-tutorial="permission-mode-dropdown"]') as HTMLElement
    expect(trigger).toBeTruthy()
    // POO-363 规则 01: no defaultPermissionMode in context → the shared
    // default mode (allow-all) is displayed.
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('allow-all')

    // Open dropdown: goal-mode item must NOT appear (no onGoalModeToggle on landing).
    // POO-565: the dropdown offers the two base modes only.
    fireEvent.click(trigger)
    await waitFor(() => expect(screen.getByText(i18n.t('mode.askToEdit'))).toBeTruthy())
    expect(screen.queryByText(i18n.t('goal.modeMenuLabel'))).toBeNull()

    // Select the 'ask' base mode and send first message.
    fireEvent.click(screen.getByText(i18n.t('mode.askToEdit')))
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('ask')

    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createArgs).toHaveLength(1))
    expect(createArgs[0].options?.permissionMode).toBe('ask')
  })

  it('compact landing omits desktop toolbarLeadingSlot, wires compact permission selector, and forwards chosen mode to onCreateSession', async () => {
    makeHarness()
    const createArgs: Array<{ workspaceId: string; options?: Record<string, unknown> }> = []
    const contextValue = {
      onCreateSession: async (workspaceId: string, options?: Record<string, unknown>) => {
        createArgs.push({ workspaceId, options })
        return {
          id: 'session-mode-compact',
          accountId: SCOPE.accountId,
          productSpaceId: SCOPE.productSpaceId,
          projectId: ACTIVE_PROJECT.projectId,
        }
      },
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: true,
    }
    renderEmptyState(contextValue)

    expect(document.querySelector('[data-tutorial="permission-mode-dropdown"]')).toBeNull()
    const compactTrigger = screen.getByTestId('compact-permission-mode-trigger')
    expect(compactTrigger).toBeTruthy()

    fireEvent.click(compactTrigger)
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('allow-all')

    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createArgs).toHaveLength(1))
    expect(createArgs[0].options?.permissionMode).toBe('allow-all')
  })

  it('Shift+Tab (chat.cyclePermissionMode) toggles the landing plan overlay and never touches the base mode (POO-565)', async () => {
    makeHarness()
    const createArgs: Array<{ options?: Record<string, unknown> }> = []
    const contextValue = {
      onCreateSession: async (_workspaceId: string, options?: Record<string, unknown>) => {
        createArgs.push({ options })
        return {
          id: 'session-cycle',
          accountId: SCOPE.accountId,
          productSpaceId: SCOPE.productSpaceId,
          projectId: ACTIVE_PROJECT.projectId,
        }
      },
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: false,
      enabledModes: ['ask', 'allow-all'],
    }
    renderEmptyState(contextValue)

    const composer = screen.getByTestId('empty-state-composer')
    // POO-363 规则 01: initial mode is the shared default (allow-all). SHIFT+TAB
    // no longer rotates it (POO-565) — the base mode stays untouched.
    expect(composer.getAttribute('data-permission-mode')).toBe('allow-all')

    // Shift+Tab #1 → plan overlay ON; Shift+Tab #2 → OFF.
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', shiftKey: true })
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', shiftKey: true })

    // The first send carries the toggled overlay; NO setPermissionMode-style
    // explicit base mode rides along (the draft pick is untouched).
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createArgs).toHaveLength(1))
    expect(createArgs[0].options?.permissionMode).toBeUndefined()
    expect(createArgs[0].options?.planMode).toBe(false)

    // A follow-up Shift+Tab turns the overlay back ON for the next session.
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', shiftKey: true })
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createArgs).toHaveLength(2))
    expect(createArgs[1].options?.permissionMode).toBeUndefined()
    expect(createArgs[1].options?.planMode).toBe(true)
  })

  it('Shift+Tab is suppressed while a dialog overlay or project sub-pane is open (POO-565)', async () => {
    makeHarness()
    const createArgs: Array<{ options?: Record<string, unknown> }> = []
    const contextValue = {
      onCreateSession: async (_workspaceId: string, options?: Record<string, unknown>) => {
        createArgs.push({ options })
        return {
          id: 'session-cycle-gated',
          accountId: SCOPE.accountId,
          productSpaceId: SCOPE.productSpaceId,
          projectId: ACTIVE_PROJECT.projectId,
        }
      },
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: false,
      enabledModes: ['ask', 'allow-all'],
    }
    renderEmptyState(contextValue)

    // When a dialog overlay is open, Shift+Tab must NOT toggle the overlay.
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    try {
      fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', shiftKey: true })
    } finally {
      dialog.remove()
    }

    // When the project sub-pane (文件) is visible, Shift+Tab must NOT toggle.
    const filesBtn = screen.getByTestId('pc-tab-files')
    fireEvent.click(filesBtn)
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', shiftKey: true })

    // Neither suppressed press reached the draft: the created session options
    // carry no planMode key at all.
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createArgs).toHaveLength(1))
    expect(createArgs[0].options?.planMode).toBeUndefined()
  })

  it('switching between Project A and Project B keeps per-project permissionMode drafts isolated without stale state', async () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({
        id: 'session-iso',
        accountId: SCOPE.accountId,
        productSpaceId: SCOPE.productSpaceId,
        projectId: ACTIVE_PROJECT.projectId,
      }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: true,
    }
    const projectA = { ...ACTIVE_PROJECT, projectId: 'proj-iso-a', name: '项目 A' }
    const projectB = { ...ACTIVE_PROJECT, projectId: 'proj-iso-b', name: '项目 B' }

    setActiveProject(projectA)
    const { rerender } = renderEmptyState(contextValue)
    // POO-363 规则 01: initial mode is the shared default (allow-all).
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('allow-all')

    // Pick 'allow-all' on Project A (explicit selection through the trigger)
    fireEvent.click(screen.getByTestId('compact-permission-mode-trigger'))
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('allow-all')

    // Switch to Project B -> immediately sees the default mode again (no stale draft)
    setActiveProject(projectB)
    rerender(withProviders(createElement(Provider, { value: contextValue }, createElement(
      ProjectConversationEmptyState,
      { ...SCOPE, projectName: '项目 B' },
    ))))
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('allow-all')

    // Switch back to Project A -> retains 'allow-all'
    setActiveProject(projectA)
    rerender(withProviders(createElement(Provider, { value: contextValue }, createElement(
      ProjectConversationEmptyState,
      { ...SCOPE, projectName: '项目 A' },
    ))))
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('allow-all')
  })

  it('onCreateSession failure retains selected permissionMode for retry, and successful send clears draft to default', async () => {
    makeHarness()
    const createArgs: Array<{ workspaceId: string; options?: Record<string, unknown> }> = []
    let shouldFail = true
    const contextValue = {
      onCreateSession: async (workspaceId: string, options?: Record<string, unknown>) => {
        createArgs.push({ workspaceId, options })
        if (shouldFail) throw new Error('network error')
        return {
          id: 'session-retry-ok',
          accountId: SCOPE.accountId,
          productSpaceId: SCOPE.productSpaceId,
          projectId: 'proj-retry-mode',
        }
      },
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: true,
      defaultPermissionMode: 'ask',
    }
    const retryProject = { ...ACTIVE_PROJECT, projectId: 'proj-retry-mode', name: '重试项目' }
    setActiveProject(retryProject)
    renderEmptyState(contextValue)

    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('ask')

    // User selects 'allow-all'
    fireEvent.click(screen.getByTestId('compact-permission-mode-trigger'))
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('allow-all')

    // First send fails -> selected mode is retained
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createArgs).toHaveLength(1))
    expect(createArgs[0].options?.permissionMode).toBe('allow-all')
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('allow-all')

    // Retry succeeds -> sends 'allow-all', then clears draft and resets to workspace default ('ask')
    shouldFail = false
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createArgs).toHaveLength(2))
    expect(createArgs[1].options?.permissionMode).toBe('allow-all')
    await waitFor(() => {
      expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('ask')
    })
  })

  it('untouched landing respects workspace defaultPermissionMode without forcing ask', async () => {
    makeHarness()
    const createArgs: Array<{ workspaceId: string; options?: Record<string, unknown> }> = []
    const contextValue = {
      onCreateSession: async (workspaceId: string, options?: Record<string, unknown>) => {
        createArgs.push({ workspaceId, options })
        return {
          id: 'session-ws-default',
          accountId: SCOPE.accountId,
          productSpaceId: SCOPE.productSpaceId,
          projectId: 'proj-ws-default',
        }
      },
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: false,
      defaultPermissionMode: 'ask',
    }
    setActiveProject({ ...ACTIVE_PROJECT, projectId: 'proj-ws-default', name: '默认权限项目' })
    renderEmptyState(contextValue)

    // UI displays workspace default ('ask')
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-permission-mode')).toBe('ask')

    // Sending without touching the picker omits permissionMode so SessionManager applies workspace default authoritatively
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(createArgs).toHaveLength(1))
    expect(createArgs[0].options?.permissionMode).toBeUndefined()
  })

  it('competing AppShell chat.cyclePermissionMode handler registered FIRST yields to landing page when navState.details is null despite stale session.selected', () => {
    makeHarness()
    const appShellCycleCalls: string[] = []

    function CompetingAppShellCycleHandler({
      focusedSessionId,
      navState,
      selectedSessionId,
    }: {
      focusedSessionId: string | null
      navState: NavigationState
      selectedSessionId: string | null
    }) {
      const cyclePermissionTargetSessionId =
        focusedSessionId ?? (isSessionsNavigation(navState) && navState.details?.type === 'session' ? selectedSessionId : null)

      useAction('chat.cyclePermissionMode', () => {
        if (cyclePermissionTargetSessionId) {
          appShellCycleCalls.push(cyclePermissionTargetSessionId)
        }
      }, { enabled: () => Boolean(cyclePermissionTargetSessionId) })

      return null
    }

    const contextValue = {
      onCreateSession: async () => ({
        id: 'session-competing',
        accountId: SCOPE.accountId,
        productSpaceId: SCOPE.productSpaceId,
        projectId: 'proj-competing-cycle',
      }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: false,
      enabledModes: ['ask', 'allow-all'],
    }

    setActiveProject({ ...ACTIVE_PROJECT, projectId: 'proj-competing-cycle', name: '竞争注册项目' })

    // Step 1: Register AppShell's handler FIRST inside ActionRegistryProvider while viewing session-X.
    const viewingSessionNav: NavigationState = {
      navigator: 'sessions',
      filter: { kind: 'allSessions' },
      details: { type: 'session', sessionId: 'stale-session-X' },
    }
    const { rerender } = render(withProviders(createElement(
      Provider,
      { value: contextValue },
      createElement(
        'div',
        {},
        createElement(CompetingAppShellCycleHandler, {
          focusedSessionId: null,
          navState: viewingSessionNav,
          selectedSessionId: 'stale-session-X',
        }),
        null,
      ),
    )))

    // Confirm the AppShell handler IS active when a session is displayed.
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', shiftKey: true })
    expect(appShellCycleCalls).toEqual(['stale-session-X'])
    appShellCycleCalls.length = 0

    // Step 2: Land on project empty state (focusedSessionId = null, navState.details = null)
    // with stale session.selected still holding 'stale-session-X', and mount
    // ProjectConversationEmptyState AFTER the already-registered AppShell handler
    // inside the SAME ActionRegistryProvider.
    const emptyLandingNav: NavigationState = {
      navigator: 'sessions',
      filter: { kind: 'allSessions' },
      details: null,
    }
    rerender(withProviders(createElement(
      Provider,
      { value: contextValue },
      createElement(
        'div',
        {},
        createElement(CompetingAppShellCycleHandler, {
          focusedSessionId: null,
          navState: emptyLandingNav,
          selectedSessionId: 'stale-session-X',
        }),
        createElement(ProjectConversationEmptyState, { ...SCOPE, projectName: '竞争注册项目' }),
      ),
    )))

    const composer = screen.getByTestId('empty-state-composer')
    const trigger = document.querySelector('[data-tutorial="permission-mode-dropdown"]') as HTMLElement
    expect(trigger).toBeTruthy()
    // POO-363 规则 01: initial mode is the shared default (allow-all).
    expect(composer.getAttribute('data-permission-mode')).toBe('allow-all')
    expect(trigger.textContent).toContain(i18n.t('mode.allow-all'))

    // Dispatch Shift+Tab: the landing page toggles the plan overlay (the base
    // mode is untouched — POO-565) and the competing AppShell handler is
    // NOT invoked (0 calls). POO-567 (Q1-A): the single chip displays the
    // overlay — after the first toggle it reads 计划 (gray face), and the
    // second toggle lands back on the base mode's label.
    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', shiftKey: true })
    expect(composer.getAttribute('data-permission-mode')).toBe('allow-all')
    expect(trigger.textContent).toContain(i18n.t('mode.planDisplayName'))
    expect(appShellCycleCalls).toHaveLength(0)

    fireEvent.keyDown(document.body, { key: 'Tab', code: 'Tab', shiftKey: true })
    expect(composer.getAttribute('data-permission-mode')).toBe('allow-all')
    expect(trigger.textContent).toContain(i18n.t('mode.allow-all'))
    expect(appShellCycleCalls).toHaveLength(0)
  })
})

describe('ProjectConversationEmptyState 企业预填词消费 (POO-253 F1)', () => {
  it('applies one-shot prefill on mount and consumes projectEmptyPrefillAtom back to null', async () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    const targetDraftKey = emptyDraftKey(SCOPE.accountId, SCOPE.productSpaceId, ACTIVE_PROJECT.projectId)
    jotaiStore.set(projectEmptyPrefillAtom, {
      draftKey: targetDraftKey,
      input: '帮我创建一个技能：',
      nonce: 1,
    })

    renderEmptyState(contextValue)
    expect(screen.getByTestId('empty-state-send').getAttribute('data-value')).toBe('帮我创建一个技能：')
    await waitFor(() => expect(jotaiStore.get(projectEmptyPrefillAtom)).toBeNull())
    // Draft keeps the prefill after atom consumption
    expect(screen.getByTestId('empty-state-send').getAttribute('data-value')).toBe('帮我创建一个技能：')
  })

  it('applies one-shot prefill when empty state is already mounted and ignores other projects', async () => {
    makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)

    // Prefill for a different project must NOT affect this composer
    await act(async () => {
      jotaiStore.set(projectEmptyPrefillAtom, {
        draftKey: emptyDraftKey(SCOPE.accountId, SCOPE.productSpaceId, 'proj-other'),
        input: '不应串项目',
        nonce: 2,
      })
    })
    expect(screen.getByTestId('empty-state-send').getAttribute('data-value')).not.toBe('不应串项目')
    expect(jotaiStore.get(projectEmptyPrefillAtom)).not.toBeNull()

    // Prefill for THIS project updates the mounted composer immediately
    await act(async () => {
      jotaiStore.set(projectEmptyPrefillAtom, {
        draftKey: emptyDraftKey(SCOPE.accountId, SCOPE.productSpaceId, ACTIVE_PROJECT.projectId),
        input: '帮我创建一个技能：',
        nonce: 3,
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId('empty-state-send').getAttribute('data-value')).toBe('帮我创建一个技能：')
      expect(jotaiStore.get(projectEmptyPrefillAtom)).toBeNull()
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// POO-269 UI-2b (D13/D14): 个人项目落地页 — 成员面仅企业，提示语个人口吻。
// projectScope 在个人下必须仍非空：它同时是项目作曲器（projectComposer）与
// 紧凑页签（pc-tabs）的开关；只有成员部分按企业门控。
// ─────────────────────────────────────────────────────────────────────────────
describe('ProjectConversationEmptyState 个人项目落地页 (POO-269 UI-2b)', () => {
  const PERSONAL_SPACE_CTX = {
    accountId: SCOPE.accountId,
    activeProductSpaceId: SCOPE.productSpaceId,
    activeProductSpace: {
      kind: 'personal',
      id: SCOPE.productSpaceId,
      name: '我的空间',
      accessMode: 'active',
      payer: { kind: 'account' },
    },
    productSpaces: [],
    allProductSpaces: [],
    personalProductSpaceId: SCOPE.productSpaceId,
    productSpaceContextKey: createProductSpaceContextKey(SCOPE.accountId, SCOPE.productSpaceId),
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
  const PersonalSpaceProvider = ProductSpaceProvider as unknown as (
    props: { children?: ReactElement; value?: unknown },
  ) => ReactElement
  const LooseEmptyState = ProjectConversationEmptyState as unknown as (
    props: Record<string, unknown>,
  ) => ReactElement

  /** The personal harness: the surface gets NO viewerRole/enterpriseId props
   * (a personal project carries neither), the entered project row omits the
   * enterprise id, and the pm member reads are SPIED — a personal surface
   * must not issue them at all. */
  function makePersonalHarness() {
    const memberReads = { roster: 0, colleagues: 0 }
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        pmListProjectMembers: async () => {
          memberReads.roster += 1
          return { contractVersion: 'poo205-contract-r1', projectId: ACTIVE_PROJECT.projectId, members: [] }
        },
        pmListOrganizationColleagues: async () => {
          memberReads.colleagues += 1
          return { contractVersion: 'poo205-contract-r1', organizationEnterpriseId: 'ent-1', colleagues: [] }
        },
        pcSearchAssets: async () => [],
      },
    })
    return memberReads
  }

  function renderPersonalEmptyState(contextValue: Record<string, unknown>, extraProps: Record<string, unknown> = {}) {
    return render(withProviders(
      createElement(PersonalSpaceProvider, { value: PERSONAL_SPACE_CTX },
        createElement(Provider, { value: contextValue }, createElement(
          LooseEmptyState,
          {
            accountId: SCOPE.accountId,
            workspaceId: SCOPE.workspaceId,
            productSpaceId: SCOPE.productSpaceId,
            projectName: '默认项目',
            ...extraProps,
          },
        )),
      ),
    ))
  }

  it('个人项目：提示语为个人口吻、后不带「邀请同事」；桌面头部只有 文件/置顶；名册零读取', async () => {
    const memberReads = makePersonalHarness()
    // The entered project of a personal space carries NO enterprise id (the
    // outer beforeEach seeds the enterprise row — override it HERE, not in a
    // nested beforeEach, to stay independent of hook ordering).
    setActiveProject({ ...ACTIVE_PROJECT, organizationEnterpriseId: undefined })
    renderPersonalEmptyState({
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    })

    // Q2 定案 B: the hint speaks in the personal tone (U9 键值) — and the
    // enterprise-only 「邀请同事」 link never follows it.
    const hint = screen.getByTestId('project-entry-empty-hint')
    expect(hint.textContent).toContain('先把文件放进来，或者直接开聊。')
    expect(hint.textContent).not.toContain('有权限使用的项目资料')
    expect(hint.textContent).not.toContain('邀请同事')
    expect(screen.queryByTestId('project-entry-action-invite')).toBeNull()
    // D13: the header cluster keeps 文件/置顶 but loses the members entry…
    expect(screen.getByTestId('pc-view-buttons')).toBeTruthy()
    expect(screen.queryByTestId('pc-members-button')).toBeNull()
    // …and no pm member read may fire behind the personal face.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    expect(memberReads.roster).toBe(0)
    expect(memberReads.colleagues).toBe(0)
  })

  it('个人项目：projectScope 仍非空 — 作曲器项目化与紧凑页签都在；紧凑头部也无成员按钮', () => {
    makePersonalHarness()
    setActiveProject({ ...ACTIVE_PROJECT, organizationEnterpriseId: undefined })
    renderPersonalEmptyState({
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
      isCompactMode: true,
    })

    // The composer's project presentation and the compact tab strip BOTH hang
    // off projectScope — they must survive the enterprise-only member gating.
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-project-composer')).toBe('true')
    expect(screen.getByTestId('pc-tabs')).toBeTruthy()
    expect(screen.queryByTestId('pc-view-buttons')).toBeNull()
    expect(screen.queryByTestId('pc-members-button')).toBeNull()
  })

  it('企业同夹具对照：成员入口与「邀请同事」保持生产形态（个人门控不外溢）；名册线恰好读取一次', async () => {
    const memberReads = makePersonalHarness()
    setActiveProject({ ...ACTIVE_PROJECT })
    render(withProviders(
      createElement(Provider, { value: {
        onCreateSession: async () => ({ id: 'x' }),
        onSendMessage: () => {},
        filePreview: null,
        filePreviewVisible: false,
      } }, createElement(
        LooseEmptyState,
        { ...SCOPE },
      )),
    ))

    const hint = screen.getByTestId('project-entry-empty-hint')
    expect(hint.textContent).toContain('有权限使用的项目资料')
    expect(screen.getByTestId('project-entry-action-invite')).toBeTruthy()
    expect(screen.getByTestId('pc-members-button')).toBeTruthy()
    expect(screen.getByTestId('empty-state-composer').getAttribute('data-project-composer')).toBe('true')
    // POO-269 UI-2b review, amended by POO-383 U4 (PFR-47): the enterprise
    // landing DOES read the pm member line — exactly ONE read now: the entry
    // roster (useCollaborationRoster feeding「成员 N」) and the mounted-but-
    // closed members panel's prefetch (useProjectMembers) SHARE the store's
    // single flight instead of double-reading. The colleagues read stays
    // idle until the panel actually opens on the directory page. This is the
    // contrast that makes the personal zero above meaningful.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    expect(memberReads.roster).toBe(1)
    expect(memberReads.colleagues).toBe(0)
  })
})

/**
 * POO-415: the landing page warms the scoped compute-selection cache on
 * mount, so the first send's sessions:create no longer waits on a cold admin
 * round-trip. The surface fire-and-forgets the call: no state, no re-render,
 * and the submit path never waits on it.
 */
describe('ProjectConversationEmptyState compute-selection prefetch (POO-415)', () => {
  it('mount fires exactly one prefetch for this component scope', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    const view = renderEmptyState(contextValue)
    await act(async () => {})
    expect(calls.prefetchCalls).toBe(1)

    // Re-render with the same scope identity: no second warm-up.
    view.rerender(withProviders(createElement(Provider, { value: contextValue }, createElement(
      ProjectConversationEmptyState,
      { ...SCOPE },
    ))))
    await act(async () => {})
    expect(calls.prefetchCalls).toBe(1)

    // A REMOUNT is a new landing visit: one more warm-up.
    view.unmount()
    renderEmptyState(contextValue)
    await act(async () => {})
    expect(calls.prefetchCalls).toBe(2)
  })

  it('composer focus and input re-arm the warm-up, throttled to one call per 10s', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)
    await act(async () => {})
    // The mount warm-up armed the throttle window.
    expect(calls.prefetchCalls).toBe(1)

    // Sustained typing inside the 10s window: the throttle absorbs every
    // input-change re-arm (the mount call already covered this window).
    for (let i = 0; i < 3; i += 1) {
      fireEvent.click(screen.getByTestId('empty-state-type'))
      await act(async () => {})
    }
    expect(calls.prefetchCalls).toBe(1)

    // Focus inside the same window: still absorbed.
    fireEvent.click(screen.getByTestId('empty-state-focus'))
    await act(async () => {})
    expect(calls.prefetchCalls).toBe(1)
  })

  it('after the 10s window elapses, input and focus each re-arm another warm-up', async () => {
    const calls = makeHarness()
    const contextValue = {
      onCreateSession: async () => ({ id: 'x' }),
      onSendMessage: () => {},
      filePreview: null,
      filePreviewVisible: false,
    }
    // The throttle reads Date.now() — stub the clock the same way the other
    // isolated fixtures do, so the 10s window can be advanced deterministically.
    const realDateNow = Date.now
    let now = realDateNow()
    Date.now = () => now
    try {
      renderEmptyState(contextValue)
      await act(async () => {})
      // The mount warm-up armed the throttle window at `now`.
      expect(calls.prefetchCalls).toBe(1)

      // Advance past the 10s window: the next input-change re-arm fires
      // another warm-up (the cache only lives 60s — a user still typing
      // after the window must not hit the cold path on Enter).
      now += 10_001
      fireEvent.click(screen.getByTestId('empty-state-type'))
      await act(async () => {})
      expect(calls.prefetchCalls).toBe(2)

      // Another full window later, a composer focus re-arms it again.
      now += 10_001
      fireEvent.click(screen.getByTestId('empty-state-focus'))
      await act(async () => {})
      expect(calls.prefetchCalls).toBe(3)
    } finally {
      Date.now = realDateNow
    }
  })

  it('a rejected prefetch never breaks rendering or the first send', async () => {
    const calls = makeHarness()
    adminPrefetchImpl = async () => {
      throw new Error('fixture prefetch failure')
    }
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        return { id: 'session-pf', productSpaceId: SCOPE.productSpaceId, accountId: SCOPE.accountId, projectId: ACTIVE_PROJECT.projectId }
      },
      onSendMessage: () => {
        calls.sendCalls += 1
      },
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    expect(calls.prefetchCalls).toBe(1)
    // The surface is fully rendered despite the rejected warm-up.
    expect(screen.getByTestId('project-entry-empty')).toBeTruthy()
    expect(screen.getByTestId('empty-state-send')).toBeTruthy()

    // The trusted first send goes out untouched by the prefetch failure.
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(calls.createCalls).toBe(1))
    expect(calls.sendCalls).toBe(1)
    expect(navigatedTo).toEqual(['session:session-pf'])
  })

  it('the submit path never waits for the prefetch to settle', async () => {
    const calls = makeHarness()
    let releasePrefetch: (value: { prefetched: boolean }) => void = () => {}
    const pendingPrefetch = new Promise<{ prefetched: boolean }>(resolve => {
      releasePrefetch = resolve
    })
    adminPrefetchImpl = () => pendingPrefetch
    const contextValue = {
      onCreateSession: async () => {
        calls.createCalls += 1
        return { id: 'session-gate', productSpaceId: SCOPE.productSpaceId, accountId: SCOPE.accountId, projectId: ACTIVE_PROJECT.projectId }
      },
      onSendMessage: () => {
        calls.sendCalls += 1
      },
      filePreview: null,
      filePreviewVisible: false,
    }
    renderEmptyState(contextValue)
    await act(async () => {})
    expect(calls.prefetchCalls).toBe(1)

    // The prefetch is STILL pending, yet the create→send handoff completes.
    fireEvent.click(screen.getByTestId('empty-state-send'))
    await waitFor(() => expect(calls.createCalls).toBe(1))
    expect(calls.sendCalls).toBe(1)

    // Settle the dangling warm-up so the harness ends without a hung handle.
    await act(async () => {
      releasePrefetch({ prefetched: true })
      await pendingPrefetch
    })
  })
})


// ============================================================================
// POO-438: the prewarm trigger is gated to the managed-desktop shape.
// Final arbitration: the PRODUCTION managed connection is pi_compat + a
// gateway customEndpoint + managedBy 'admin' — so `managedBy` (not
// `customEndpoint`) is the user-endpoint signal, and the production shape
// MUST trigger. Pins the Bedrock exclusion (review low) and the non-managed
// user custom endpoint exclusion. The renderer is the trigger gate; the
// server re-checks the shape and the fingerprint before any adoption.
// ============================================================================
describe('POO-438: the prewarm trigger fires only for the managed-desktop shape', () => {
  /** A harness with the pm/prompt stubs (same as makeHarness) plus a
   *  counted `prewarmAgent` — the observable of the trigger. */
  function makePrewarmHarness(): { prewarmCalls: number } {
    const calls = { prewarmCalls: 0 }
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        pmListProjectMembers: async () => ({
          contractVersion: 'poo205-contract-r1',
          projectId: ACTIVE_PROJECT.projectId,
          members: [],
        }),
        pmListOrganizationColleagues: async () => ({
          contractVersion: 'poo205-contract-r1',
          organizationEnterpriseId: SCOPE.enterpriseId,
          colleagues: [],
        }),
        pcSearchAssets: async () => [],
        ppromptList: async () => ({
          contractVersion: 1,
          projectId: ACTIVE_PROJECT.projectId,
          revision: 'r-prewarm',
          canReview: false,
          prompts: [],
        }),
        adminPrefetchComputeSelection: async () => ({ prefetched: false, reason: 'no-scope' }),
        prewarmAgent: async () => { calls.prewarmCalls += 1 },
      },
    })
    return calls
  }

  // The PRODUCTION managed shape (final arbitration): the Polo Admin gateway
  // wire sample through the sync transform — pi_compat + customEndpoint
  // openai-completions + managedBy 'admin' retained.
  const managedConnection = (extra: Record<string, unknown> = {}) => ({
    slug: 'eff-conn', name: 'Effective',
    providerType: 'pi_compat', authType: 'api_key_with_endpoint',
    baseUrl: 'https://gateway.fixture.invalid/v1',
    customEndpoint: { api: 'openai-completions' },
    defaultModel: 'unit-main', managedBy: 'admin', createdAt: 1,
    isAuthenticated: true,
    ...extra,
  })

  it('托管网关：the production managed connection (admin + gateway customEndpoint) fires exactly one prewarm', async () => {
    const calls = makePrewarmHarness()
    renderEmptyState({ onCreateSession: async () => ({ id: 'x' }), onSendMessage: () => {}, filePreview: null, filePreviewVisible: false, llmConnections: [managedConnection()] })
    // Before the final-arbitration fix this stayed at 0: `!customEndpoint`
    // excluded the production gateway shape, so the IPC never fired.
    await waitFor(() => expect(calls.prewarmCalls).toBe(1))
    await act(async () => {})
    // Re-fires are cheap no-ops server-side; the renderer still only fires
    // per eligibility change, not per render.
    expect(calls.prewarmCalls).toBe(1)
  })

  it('用户自定义端点：a non-managed USER custom endpoint does NOT prewarm', async () => {
    const calls = makePrewarmHarness()
    renderEmptyState({
      onCreateSession: async () => ({ id: 'x' }), onSendMessage: () => {}, filePreview: null, filePreviewVisible: false,
      llmConnections: [managedConnection({ managedBy: undefined, customEndpoint: { api: 'anthropic-messages' } })],
    })
    await act(async () => {})
    expect(calls.prewarmCalls).toBe(0)
  })

  it('Bedrock：a bedrock effective connection does NOT prewarm (review low)', async () => {
    const calls = makePrewarmHarness()
    renderEmptyState({
      onCreateSession: async () => ({ id: 'x' }), onSendMessage: () => {}, filePreview: null, filePreviewVisible: false,
      // Production managed Bedrock is providerType 'pi' with no gateway endpoint.
      llmConnections: [managedConnection({ providerType: 'pi', customEndpoint: undefined, piAuthProvider: 'amazon-bedrock' })],
    })
    await act(async () => {})
    expect(calls.prewarmCalls).toBe(0)
  })
})
