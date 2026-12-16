import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { PmUpdateProjectInputSchema } from '@polo-ai/shared/protocol'
import { encodeRpcErrorCodeInMessage } from '../../../../shared/rpc-error-bridge'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement, type ReactElement } from 'react'
import type { SidebarItem } from '../LeftSidebar'

/**
 * POO-205 C8 (R7/R8), trimmed by POO-208 — the ENTERPRISE project tab's
 * sidebar identity and its settings dialog, isolated happy-dom render.
 * Proven contracts:
 *
 * - the sidebar TRIM is the whitelist {allSessions, labels}; sources / skills
 *   / automations / assistant settings (workspace-global rows) never survive
 *   it, and the gate answers FALSE for a personal space on a project tab —
 *   the personal sidebar is untouched (the反例);
 * - the header carries the project identity (name + one-line purpose) and the
 *   settings gear — and NO「新建会话」button (POO-207: the navigator header
 *   owns new-session);
 * - POO-208: NO members entry — the chat header is the single members home;
 *   the sidebar hosts no members PANEL;
 * - the settings dialog: per-field length counters, a success toast, PATCH
 *   semantics (only changed fields travel), pm wire codes surfaced through
 *   the shared mapping — and a MEMBER sees the READ-ONLY face with the full
 *   instructions instead of an editing form.
 */

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '__client_workbench_dialog__',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchPrimaryClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))
// POO-301: the sidebar header now hosts the corner 返回首页 button, whose
// PanelHeaderCenterButton pulls the @polo-ai/ui barrel — stub pdfjs (Vite's
// ?url pipeline) and Sentry at the module edge like the sibling harnesses.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))

GlobalRegistrator.register()
setupI18n()

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')

const SCOPE = {
  accountId: 'account-a',
  productSpaceId: 'space-org',
  organizationEnterpriseId: 'ent-org',
  projectId: 'pj-1',
}

const INSTRUCTIONS_TEXT = '回答一律用中文；引用资料时给出处。'

function activeProject(overrides: Record<string, unknown> = {}) {
  return {
    accountId: SCOPE.accountId,
    organizationProductSpaceId: SCOPE.productSpaceId,
    organizationEnterpriseId: SCOPE.organizationEnterpriseId,
    projectId: SCOPE.projectId,
    name: '华东区资料库',
    purpose: '区域销售资料与口径',
    instructions: INSTRUCTIONS_TEXT,
    myRole: 'owner' as const,
    ...overrides,
  }
}

function member(accountId: string, name: string, role: 'owner' | 'manager' | 'member') {
  return { accountId, displayName: name, role, createdAt: '2026-11-08T00:00:00.000Z' }
}

interface Harness {
  listCalls: Array<Record<string, unknown>>
  updateCalls: Array<Record<string, unknown>>
  listMembers: Array<Record<string, unknown>>
  updateResponse: Record<string, unknown> | Error
}

function makeHarness(options: { members?: Array<Record<string, unknown>> } = {}): Harness {
  const harness: Harness = {
    listCalls: [],
    updateCalls: [],
    listMembers: options.members ?? [
      member(SCOPE.accountId, '李明', 'owner'),
      member('owner-1', '王芳', 'member'),
    ],
    updateResponse: {},
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pmListProjectMembers: async (input: Record<string, unknown>) => {
        harness.listCalls.push(input)
        return {
          contractVersion: 'poo205-contract-r1',
          projectId: SCOPE.projectId,
          members: harness.listMembers,
        }
      },
      pmUpdateProject: async (input: Record<string, unknown>) => {
        harness.updateCalls.push(input)
        PmUpdateProjectInputSchema.parse(input)
        if (harness.updateResponse instanceof Error) throw harness.updateResponse
        return harness.updateResponse
      },
    },
  })
  return harness
}

// The settings view reads the committed space for the pm scope; the sidebar
// itself never does. A minimal enterprise value matches the fixture scope.
// POO-301: the corner 返回首页 button pulls TabShellContext, whose graph
// (ProductSpaceAppLaunchBridge etc.) reads two more exports of this module —
// export-existence only, the hooks never run in this harness.
mock.module('@/context/ProductSpaceContext', () => ({
  useProductSpaceContext: () => ({
    accountId: SCOPE.accountId,
    activeProductSpace: { id: SCOPE.productSpaceId, kind: 'enterprise', enterpriseId: SCOPE.organizationEnterpriseId, name: 'Ent' },
  }),
  useOptionalProductSpaceContext: () => null,
  useProductSpaceAppLaunchHandoff: () => null,
}))

const toastSuccessCalls: Array<unknown[]> = []
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => { void args },
    success: (...args: unknown[]) => { toastSuccessCalls.push(args) },
  },
}))

async function renderSidebar(
  props: Record<string, unknown> = {},
  options: { members?: Array<Record<string, unknown>>; cornerHomeHost?: 'sidebar' } = {},
) {
  const harness = makeHarness(options)
  const { ProjectTabSidebar } = await import('../ProjectTabSidebar')
  const onProjectSaved = mock(() => {})
  let surface: ReactElement = createElement(ProjectTabSidebar, {
    project: activeProject(),
    onProjectSaved,
    ...props,
  })
  // POO-301 RT-05: an AppShellProvider publishing projectCornerHomeHost='sidebar'
  // makes the header render the corner 返回首页 button, whose ProjectTabHomeButton
  // reads TabShellContext (useTabShell throws without a provider) — provide
  // both, mirroring the real App tree above this surface. Inert double: only
  // presence/label/position are asserted here (the click contract lives in
  // the ProjectConversationEmptyState harness).
  if (options.cornerHomeHost) {
    const { AppShellProvider } = await import('@/context/AppShellContext')
    const { TabShellContext } = await import('@/context/TabShellContext')
    type TabShellContextValue = import('@/context/TabShellContext').TabShellContextValue
    const { POLO_TAB } = await import('../../../../shared/tab-browser-types')
    // The corner button's PanelHeaderCenterButton renders a Radix Tooltip —
    // the TooltipProvider exists above this surface in the real App tree.
    const { TooltipProvider } = await import('@polo-ai/ui')
    const tabShell: TabShellContextValue = {
      installedApps: [],
      openTabs: [POLO_TAB],
      activeTab: POLO_TAB,
      activeTabId: POLO_TAB.id,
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
    surface = createElement(
      AppShellProvider,
      {
        value: { projectCornerHomeHost: options.cornerHomeHost },
        children: createElement(TooltipProvider, {
          delayDuration: 0,
          children: createElement(TabShellContext.Provider, { value: tabShell }, surface),
        }),
      } as never,
    )
  }
  const view = render(createElement(I18nextProvider, { i18n }, surface))
  return { harness, onProjectSaved, view }
}

beforeEach(async () => {
  toastSuccessCalls.length = 0
  // POO-383 review F5: the sidebar's settings view mounts the SHARED
  // module-level members store — without a reset a case's fetched/mutated
  // roster leaks into the next case (a TTL-fresh snapshot is adopted without
  // a wire call). Same discipline as the ProjectMembersPanel harness.
  const { resetProjectMembersStoreForTests } = await import('../../project-context/project-members-store')
  const { resetProjectSigninStateForTests } = await import('../../project-context/project-signin-state')
  resetProjectMembersStoreForTests()
  resetProjectSigninStateForTests()
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

// =============================================================================
// Part A — the pure gate + whitelist trim
// =============================================================================

describe('projectTabSidebarItems (C8 R7 whitelist trim)', () => {
  it('keeps ONLY the conversation filters; every workspace-global row is retired', async () => {
    const { projectTabSidebarItems } = await import('../ProjectTabSidebar')
    const { isSeparatorItem } = await import('../LeftSidebar')
    const items = [
      { id: 'nav:allSessions', title: '全部会话', icon: null, variant: 'ghost' },
      { id: 'nav:labels', title: '标签', icon: null, variant: 'ghost' },
      { id: 'separator:chats-sources', type: 'separator' },
      { id: 'nav:sources', title: '数据源', icon: null, variant: 'ghost' },
      { id: 'nav:skills', title: '技能', icon: null, variant: 'ghost' },
      { id: 'nav:automations', title: '自动化', icon: null, variant: 'ghost' },
      { id: 'nav:settings', title: '设置', icon: null, variant: 'ghost' },
    ] as unknown as SidebarItem[]
    const kept = projectTabSidebarItems(items).filter(item => !isSeparatorItem(item))
    expect(kept.map(item => item.id)).toEqual(['nav:allSessions', 'nav:labels'])
    const ids = new Set(projectTabSidebarItems(items).map(item => isSeparatorItem(item) ? '' : item.id))
    for (const retired of ['nav:sources', 'nav:skills', 'nav:automations', 'nav:settings', 'separator:chats-sources']) {
      expect(ids.has(retired)).toBe(false)
    }
  })

  it('POO-253: whitelist includes nav:projectSkills ordered after nav:labels (with thin separator)', async () => {
    const { PROJECT_TAB_SIDEBAR_IDS, projectTabSidebarItems } = await import('../ProjectTabSidebar')
    const { isSeparatorItem } = await import('../LeftSidebar')
    expect(PROJECT_TAB_SIDEBAR_IDS.has('nav:projectSkills')).toBe(true)

    const items = [
      { id: 'nav:allSessions', title: '全部会话', icon: null, variant: 'ghost' },
      { id: 'nav:labels', title: '标签', icon: null, variant: 'ghost' },
      { id: 'separator:project-skills', type: 'separator' },
      { id: 'nav:projectSkills', title: '技能', icon: null, variant: 'ghost' },
      { id: 'separator:chats-sources', type: 'separator' },
      { id: 'nav:sources', title: '数据源', icon: null, variant: 'ghost' },
      { id: 'nav:skills', title: '技能', icon: null, variant: 'ghost' },
    ] as unknown as SidebarItem[]

    const kept = projectTabSidebarItems(items)
    const navIds = kept.filter(item => !isSeparatorItem(item)).map(item => item.id)
    expect(navIds).toEqual(['nav:allSessions', 'nav:labels', 'nav:projectSkills'])
    expect(navIds.indexOf('nav:projectSkills')).toBeGreaterThan(navIds.indexOf('nav:labels'))
    expect(kept.some(item => isSeparatorItem(item) && item.id === 'separator:project-skills')).toBe(true)
    expect(kept.some(item => !isSeparatorItem(item) && item.id === 'nav:skills')).toBe(false)
  })

  it('the gate: a committed space (enterprise OR personal) PROJECT tab is the project layout; null and other tabs are NOT (POO-269 D13 flip)', async () => {
    const { isProjectTabLayout } = await import('../ProjectTabSidebar')
    const projectTab = { type: 'project' }
    expect(isProjectTabLayout('enterprise', projectTab)).toBe(true)
    // POO-269 D13 (PSP-04): the personal project tab IS the project layout —
    // the enterprise one minus the member surfaces (gated at the consumers).
    expect(isProjectTabLayout('personal', projectTab)).toBe(true)
    // A committed-space gap (pre-hydration) keeps the unified sidebar.
    expect(isProjectTabLayout(null, projectTab)).toBe(false)
    // Other tabs keep the workspace rows in an enterprise space too.
    expect(isProjectTabLayout('enterprise', { type: 'polo' })).toBe(false)
    expect(isProjectTabLayout('enterprise', { type: 'home' })).toBe(false)
    expect(isProjectTabLayout('enterprise', null)).toBe(false)
    expect(isProjectTabLayout('personal', { type: 'home' })).toBe(false)
  })

  it('POO-253 v2: reviewsItem (待审核) is inserted IMMEDIATELY after nav:projectSkills when provided', async () => {
    const { projectTabSidebarItems } = await import('../ProjectTabSidebar')
    const { isSeparatorItem } = await import('../LeftSidebar')
    const reviewsItem = { id: 'nav:projectSkillReviews', title: '待审核 (2)', icon: null, variant: 'ghost' }
    const items = [
      { id: 'nav:allSessions', title: '全部会话', icon: null, variant: 'ghost' },
      { id: 'nav:labels', title: '标签', icon: null, variant: 'ghost' },
      { id: 'separator:project-skills', type: 'separator' },
      { id: 'nav:projectSkills', title: '技能', icon: null, variant: 'ghost' },
      { id: 'nav:sources', title: '数据源', icon: null, variant: 'ghost' },
    ] as unknown as SidebarItem[]

    const kept = projectTabSidebarItems(items, { reviewsItem: reviewsItem as SidebarItem })
    const navIds = kept.filter(item => !isSeparatorItem(item)).map(item => item.id)
    expect(navIds).toEqual(['nav:allSessions', 'nav:labels', 'nav:projectSkills', 'nav:projectSkillReviews'])
    expect(navIds.indexOf('nav:projectSkillReviews')).toBe(navIds.indexOf('nav:projectSkills') + 1)
    // The whitelist still holds: workspace-global rows never survive the trim.
    expect(navIds).not.toContain('nav:sources')
  })

  it('POO-253 v2: WITHOUT reviewsItem no reviews row is inserted (AppShell builds it only while pendingReviewCount > 0)', async () => {
    const { PROJECT_TAB_SIDEBAR_IDS, projectTabSidebarItems } = await import('../ProjectTabSidebar')
    const { isSeparatorItem } = await import('../LeftSidebar')
    // The whitelist knows the id, so an inserted row is KEPT — the row's very
    // existence is decided at build time by the absence of the item itself.
    expect(PROJECT_TAB_SIDEBAR_IDS.has('nav:projectSkillReviews')).toBe(true)

    const items = [
      { id: 'nav:allSessions', title: '全部会话', icon: null, variant: 'ghost' },
      { id: 'nav:labels', title: '标签', icon: null, variant: 'ghost' },
      { id: 'separator:project-skills', type: 'separator' },
      { id: 'nav:projectSkills', title: '技能', icon: null, variant: 'ghost' },
    ] as unknown as SidebarItem[]
    const navIds = projectTabSidebarItems(items).filter(item => !isSeparatorItem(item)).map(item => item.id)
    expect(navIds).toEqual(['nav:allSessions', 'nav:labels', 'nav:projectSkills'])
    expect(navIds).not.toContain('nav:projectSkillReviews')
  })

  it('POO-253 v2 / POO-269 D13: the reviews row can only leak via the anchor — a personal project tab DOES get the trim, but its reviewsItem is never built (pendingReviewCount 恒 0)', async () => {
    const { isProjectTabLayout, projectTabSidebarItems } = await import('../ProjectTabSidebar')
    const { isSeparatorItem } = await import('../LeftSidebar')
    const projectTab = { type: 'project' }
    // POO-269 D13 flip: a personal project tab IS the project layout, so it
    // receives the whitelist trim like the enterprise one. The reviews row
    // cannot leak there because AppShell forces its pendingReviewCount to 0
    // in a personal space — the item itself is never built (and `null`
    // pre-hydration still passes the unified list through untouched).
    expect(isProjectTabLayout('personal', projectTab)).toBe(true)
    expect(isProjectTabLayout(null, projectTab)).toBe(false)
    // And even IF a reviews item reached the pure trim without nav:projectSkills
    // present, there is no anchor — the row is not inserted anywhere else.
    const reviewsItem = { id: 'nav:projectSkillReviews', title: '待审核', icon: null, variant: 'ghost' }
    const withoutAnchor = [
      { id: 'nav:allSessions', title: '全部会话', icon: null, variant: 'ghost' },
      { id: 'nav:labels', title: '标签', icon: null, variant: 'ghost' },
    ] as unknown as SidebarItem[]
    const kept = projectTabSidebarItems(withoutAnchor, { reviewsItem: reviewsItem as SidebarItem })
    expect(kept.filter(item => !isSeparatorItem(item)).map(item => item.id))
      .toEqual(['nav:allSessions', 'nav:labels'])
  })
})

// =============================================================================
// Part B — the header render
// =============================================================================

describe('ProjectTabSidebar header (C8 R7, POO-208 trim)', () => {
  /** A personal project ref: NO organizationEnterpriseId key at all (the
   * POO-269 normalization never writes it for a personal project). */
  function personalActiveProject() {
    return {
      accountId: SCOPE.accountId,
      organizationProductSpaceId: 'space-personal',
      projectId: 'pj-personal',
      name: '默认项目',
      instructions: INSTRUCTIONS_TEXT,
      myRole: 'owner' as const,
    }
  }

  it('carries the project identity and the gear — no「新建会话」, no members entry', async () => {
    const { harness } = await renderSidebar()
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))
    expect(screen.getByTestId('project-tab-purpose').textContent).toBe('区域销售资料与口径')
    // POO-208: the sidebar lost its members row — the chat header is the
    // single members entry. No row, no hosted PANEL.
    expect(screen.queryByTestId('project-tab-members-entry')).toBeNull()
    expect(screen.queryByTestId('project-members-panel')).toBeNull()
    expect(screen.getByTestId('project-tab-settings').getAttribute('aria-label')).toBe('项目设置')
    // POO-207: the duplicate is gone — the navigator (session list) header
    // has owned new-session since POO-202.
    expect(screen.queryByTestId('project-tab-new-session')).toBeNull()
    // The workspace-global rows are not part of this header at all.
    expect(screen.queryByTestId('nav:sources')).toBeNull()
    expect(screen.queryByTestId('nav:skills')).toBeNull()
    expect(screen.queryByTestId('nav:automations')).toBeNull()
    expect(screen.queryByTestId('nav:settings')).toBeNull()
    // The roster hook still speaks: the settings dialog reads the SERVER
    // count through it (2 members read from the wire).
    await waitFor(() => expect(harness.listCalls).toHaveLength(1))
  })

  it('POO-269 D13: a PERSONAL project tab pulls NO roster and still manages — owner authority from the ref, member count 1', async () => {
    // Even with members seeded (which would answer 2 IF the roster were
    // pulled), the personal scope must never fire pm:listProjectMembers.
    const { harness } = await renderSidebar({ project: personalActiveProject() })
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('默认项目'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
    expect(harness.listCalls).toHaveLength(0)

    // canManage is TRUE: the settings dialog opens the EDITING form (not the
    // read-only member face) even though the roster never spoke — authority
    // comes from the ref's contract owner role. With the roster absent, the
    // settings summary's memberCount is the contract-literal 1 (the union
    // construction pins it to the literal; nothing can write a roster count).
    fireEvent.click(screen.getByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    expect(screen.queryByTestId('project-settings-readonly')).toBeNull()
    expect(screen.queryByTestId('project-settings-save')).toBeTruthy()
    // Still no roster call after the dialog mounted.
    expect(harness.listCalls).toHaveLength(0)
  })

  it('a project without a purpose renders the name alone (no empty purpose line)', async () => {
    await renderSidebar({ project: activeProject({ purpose: undefined }) })
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))
    expect(screen.queryByTestId('project-tab-purpose')).toBeNull()
  })
})

// =============================================================================
// Part B' — the frameless desktop header (POO-249 PROJ-UI-01)
// =============================================================================

describe('ProjectTabSidebar frameless header (POO-249 PROJ-UI-01)', () => {
  it('header always carries titlebar-drag-region and the settings gear opts out (titlebar-no-drag)', async () => {
    await renderSidebar()
    const header = screen.getByTestId('project-tab-sidebar-header')
    expect(header.className).toContain('titlebar-drag-region')

    const gear = screen.getByTestId('project-tab-settings')
    expect(gear.className).toContain('titlebar-no-drag')
  })

  it('compensateForStoplight=true pads pt-9 (36px below the macOS traffic lights); default keeps pt-2', async () => {
    await renderSidebar({ compensateForStoplight: true })
    expect(screen.getByTestId('project-tab-sidebar-header').className).toContain('pt-9')
    expect(screen.getByTestId('project-tab-sidebar-header').className).not.toContain('pt-2')

    cleanup()
    await renderSidebar()
    const header = screen.getByTestId('project-tab-sidebar-header')
    expect(header.className).toContain('pt-2')
    expect(header.className).not.toContain('pt-9')
  })
})

// =============================================================================
// Part B'' — the corner 返回首页 button (POO-301 RT-05)
// =============================================================================

describe('ProjectTabSidebar corner 返回首页 (POO-301 RT-05)', () => {
  const returnHomeLabel = () => String(i18n.t('projectTab.returnHome'))

  it('compensateForStoplight=true：角钮骑 stoplight 带——project-corner-home-slot 存在且按钮 aria-label=返回首页', async () => {
    await renderSidebar({ compensateForStoplight: true }, { cornerHomeHost: 'sidebar' })

    const slot = screen.getByTestId('project-corner-home-slot')
    const home = slot.querySelector(`[aria-label="${returnHomeLabel()}"]`)
    expect(home).toBeTruthy()
    expect(home!.getAttribute('aria-label')).toBe(returnHomeLabel())
    // The stoplight-band variant is absolutely positioned on the header,
    // outside the project-name flex row.
    expect(slot.className).toContain('absolute')
    expect(slot.contains(screen.getByTestId('project-tab-name'))).toBe(false)
    // Exactly one corner slot — no duplicate from the inline branch.
    expect(screen.getAllByTestId('project-corner-home-slot')).toHaveLength(1)
  })

  it('compensateForStoplight=false：角钮内联在项目名行——名字行 flex 的首子，紧邻 project-tab-name', async () => {
    await renderSidebar({ compensateForStoplight: false }, { cornerHomeHost: 'sidebar' })

    const name = screen.getByTestId('project-tab-name')
    const slot = screen.getByTestId('project-corner-home-slot')
    // Inline variant: the slot rides the project-name flex row as its first
    // child, the h2 directly after it — NOT the absolute stoplight band.
    expect(slot.parentElement).toBe(name.parentElement)
    expect(slot.nextElementSibling).toBe(name)
    expect(slot.className).not.toContain('absolute')
    expect(slot.querySelector(`[aria-label="${returnHomeLabel()}"]`)).toBeTruthy()
  })
})

// =============================================================================
// Part C — the settings dialog (C8 R8)
// =============================================================================

describe('ProjectTabSidebar settings dialog (C8 R8)', () => {
  it('owner: the editing form with length counters; a save PATCHes only the changed field, toasts and hands the fresh project back', async () => {
    const fresh = {
      contractVersion: 'poo205-contract-r1',
      project: {
        id: SCOPE.projectId,
        organizationEnterpriseId: SCOPE.organizationEnterpriseId,
        organizationProductSpaceId: SCOPE.productSpaceId,
        name: '华东区主资料库',
        purpose: '区域销售资料与口径',
        instructions: INSTRUCTIONS_TEXT,
        createdByAccountId: SCOPE.accountId,
        createdAt: '2026-11-08T00:00:00.000Z',
        updatedAt: '2026-11-09T00:00:00.000Z',
        myRole: 'owner',
        memberCount: 2,
      },
    }
    const { harness, onProjectSaved } = await renderSidebar()
    harness.updateResponse = fresh
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())

    // Length counters use the CONTRACT constants (256 / 2000 / 8192).
    expect(screen.getByTestId('project-settings-name-count').textContent).toBe('6/256')
    expect(screen.getByTestId('project-settings-purpose-count').textContent).toBe('9/2000')
    expect(screen.getByTestId('project-settings-instructions-count').textContent).toBe(`${INSTRUCTIONS_TEXT.length}/8192`)

    const nameInput = screen.getByTestId('project-settings-name') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: '华东区主资料库' } })
    expect(screen.getByTestId('project-settings-name-count').textContent).toBe('7/256')

    fireEvent.click(screen.getByTestId('project-settings-save'))
    await waitFor(() => expect(harness.updateCalls).toHaveLength(1))
    // PATCH semantics: only the CHANGED field travels; purpose/instructions
    // stay absent (untouched), and the wire input is .strict() — a stray key
    // would have thrown in the harness.
    const sent = harness.updateCalls[0]!
    expect((sent as { command: Record<string, unknown> }).command).toEqual({ name: '华东区主资料库' })
    // The success toast fired, the dialog closed and the host got the fresh
    // identity (which re-publishes the bus for the header).
    expect(toastSuccessCalls).toHaveLength(1)
    expect(onProjectSaved).toHaveBeenCalledTimes(1)
    expect((onProjectSaved.mock.calls[0] as unknown[])[0]).toMatchObject({ name: '华东区主资料库' })
    await waitFor(() => expect(screen.queryByTestId('project-settings-view')).toBeNull())
  })

  it('member: the READ-ONLY face shows the full instructions and offers no save', async () => {
    await renderSidebar({}, {
      members: [
        member(SCOPE.accountId, '李小明', 'member'),
        member('owner-1', '王芳', 'owner'),
      ],
    })
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-readonly')).toBeTruthy())
    // The advisory names the authority…
    // POO-358: the advisory names the (two-tier) authority — managers only.
    expect(screen.getByTestId('project-settings-readonly-hint').textContent).toContain('只有管理员可以编辑项目设置')
    // …but the content is ALL there — the instructions in full.
    expect(screen.getByTestId('project-settings-readonly-instructions').textContent).toContain(INSTRUCTIONS_TEXT)
    expect(screen.getByTestId('project-settings-readonly-name').textContent).toContain('华东区资料库')
    // POO-322: the read-only root aligns with the title (px-[20px], self-
    // scrolling) and members get no action bar at all.
    expect(screen.getByTestId('project-settings-readonly').className).toContain('px-[20px]')
    expect(screen.getByTestId('project-settings-readonly').className).toContain('pb-[20px]')
    expect(screen.queryByTestId('project-settings-footer')).toBeNull()
    expect(screen.queryByTestId('project-settings-save')).toBeNull()
    expect(screen.queryByTestId('project-settings-name')).toBeNull()
  })

  it('a prj_forbidden save answer surfaces through the shared pm mapping, not a raw code', async () => {
    const { harness } = await renderSidebar()
    // The context-bridge carriage: the code rides the message marker (E2-5),
    // exactly as the real transport delivers it.
    harness.updateResponse = new Error(encodeRpcErrorCodeInMessage('prj_forbidden', 'forbidden'))
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    const nameInput = screen.getByTestId('project-settings-name') as HTMLInputElement
    fireEvent.change(nameInput, { target: { value: '改名' } })
    fireEvent.click(screen.getByTestId('project-settings-save'))
    const error = await screen.findByTestId('project-settings-error')
    expect(error.textContent).not.toContain('prj_forbidden')
    expect(error.textContent).toContain('没有权限')
    expect(toastSuccessCalls).toHaveLength(0)
  })

  it('POO-322: the body and the DialogFooter are SIBLING direct children of the dialog content — no scroll wrapper in between', async () => {
    await renderSidebar()
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    const body = await screen.findByTestId('project-settings-view')
    const footer = screen.getByTestId('project-settings-footer')

    // The footer slot marker is what the workbench dialog composition targets
    // ([&>[data-slot=dialog-footer]]:…) — border-t / px-[20px] / py-[13px]
    // only apply to a DIRECT child of the DialogContent.
    expect(footer.getAttribute('data-slot')).toBe('dialog-footer')
    const content = body.closest<HTMLElement>('[data-slot="dialog-content"]')
    expect(content).toBeTruthy()
    expect(body.parentElement).toBe(content)
    expect(footer.parentElement).toBe(content)
    // Host contract: the workbench composition class really travels on the
    // DialogContent (body/footer common parent). The marker-string mock turns
    // a dropped `clientWorkbenchDialogClassName` wiring red — an empty-string
    // mock let it vanish without failing.
    expect(content!.className).toContain('__client_workbench_dialog__')

    // The body aligns with the title (px-[20px]), keeps a bottom pad above
    // the footer's border-t (the CreateProjectDialog rhythm), and scrolls
    // itself; the old scroll wrapper (max-h-[60vh] + pr-[2px]) is GONE.
    expect(body.className).toContain('px-[20px]')
    expect(body.className).toContain('pb-[6px]')
    expect(body.className).not.toContain('px-[4px]')
    expect(body.className).toContain('max-h-[60vh]')
    expect(body.className).toContain('overflow-y-auto')
    expect(body.contains(screen.getByTestId('project-settings-save'))).toBe(false)
    expect(footer.contains(screen.getByTestId('project-settings-save'))).toBe(true)
    expect(footer.contains(screen.getByTestId('project-settings-reset'))).toBe(true)
  })

  it('POO-322: 还原/保存 stay disabled until a change, reset restores the draft and re-disables, no save fires while disabled', async () => {
    const { harness } = await renderSidebar()
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await screen.findByTestId('project-settings-view')

    const save = () => screen.getByTestId('project-settings-save') as HTMLButtonElement
    const reset = () => screen.getByTestId('project-settings-reset') as HTMLButtonElement
    expect(save().disabled).toBe(true)
    expect(reset().disabled).toBe(true)

    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '改名' } })
    expect(save().disabled).toBe(false)
    expect(reset().disabled).toBe(false)

    fireEvent.click(reset())
    expect((screen.getByTestId('project-settings-name') as HTMLInputElement).value).toBe('华东区资料库')
    expect(save().disabled).toBe(true)
    expect(reset().disabled).toBe(true)
    // The DISABLED save is actually clicked — a disabled button must not fire
    // the update and must not close the dialog either.
    fireEvent.click(save())
    expect(harness.updateCalls).toHaveLength(0)
    expect(screen.getByTestId('project-settings-view')).toBeTruthy()
  })
})
