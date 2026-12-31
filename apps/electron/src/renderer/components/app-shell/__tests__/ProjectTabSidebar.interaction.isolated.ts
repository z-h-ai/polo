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
  /** With `holdUpdate`, releases the held pm:updateProject answer. */
  releaseUpdate: () => void
}

function makeHarness(options: { members?: Array<Record<string, unknown>>; holdUpdate?: boolean } = {}): Harness {
  let releaseUpdate: (() => void) | null = null
  const harness: Harness = {
    listCalls: [],
    updateCalls: [],
    listMembers: options.members ?? [
      member(SCOPE.accountId, '李明', 'owner'),
      member('owner-1', '王芳', 'member'),
    ],
    updateResponse: {},
    releaseUpdate: () => { releaseUpdate?.() },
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
        // Hold the answer mid-flight so the harness can observe the SAVING
        // state (the view's saving indicator, the host's close freeze).
        if (options.holdUpdate) await new Promise<void>(resolve => { releaseUpdate = resolve })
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
  options: { members?: Array<Record<string, unknown>>; holdUpdate?: boolean } = {},
) {
  const harness = makeHarness(options)
  const { ProjectTabSidebar } = await import('../ProjectTabSidebar')
  const onProjectSaved = mock(() => {})
  const surface: ReactElement = createElement(ProjectTabSidebar, {
    project: activeProject(),
    onProjectSaved,
    ...props,
  })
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
// Part B' — POO-393 U1/U2 regression guard: the header is ordinary chrome again
// =============================================================================

describe('ProjectTabSidebar header chrome (POO-393 U1/U2)', () => {
  it('no drag region, no stoplight padding, no corner 返回首页 button (POO-249/POO-301 retired)', async () => {
    await renderSidebar()
    const header = screen.getByTestId('project-tab-sidebar-header')
    expect(header.className).toContain('pt-2')
    expect(header.className).not.toContain('pt-9')
    expect(header.className).not.toContain('titlebar-drag-region')
    expect(screen.queryByTestId('project-corner-home-slot')).toBeNull()
    expect(screen.queryByTestId('project-home-button')).toBeNull()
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

// =============================================================================
// Part D — POO-393 U4: the settings dialog's 放弃未保存的修改 confirm. Every
// close path (the dialog X, Esc, outside click) funnels through Radix's
// onOpenChange(false), so one guard covers all three; the SAVE path closes
// without asking.
// =============================================================================

describe('ProjectSettingsView autoFocusName prop (POO-430 Fix-B, component-level)', () => {
  it('autoFocusName=true：名称输入获得焦点；缺省（项目设置/gear 打开）不抢焦点', async () => {
    const { ProjectSettingsView } = await import('@/components/projects/ProjectSettingsView')
    const onSaved = mock(() => {})
    const summary = {
      id: SCOPE.projectId,
      name: '华东区资料库',
      purpose: '区域销售资料与口径',
      instructions: INSTRUCTIONS_TEXT,
      myRole: 'owner' as const,
      memberCount: 2,
      createdByAccountId: SCOPE.accountId,
      organizationEnterpriseId: SCOPE.organizationEnterpriseId,
      organizationProductSpaceId: SCOPE.productSpaceId,
      createdAt: '',
      updatedAt: '',
    }
    const mount = (autoFocusName?: boolean) => {
      const props: Record<string, unknown> = { project: summary, canManage: true, onSaved }
      if (autoFocusName !== undefined) props.autoFocusName = autoFocusName
      return render(createElement(I18nextProvider, { i18n }, createElement(ProjectSettingsView, props as never)))
    }

    // With the hint (the 重命名 entry): the name input OWNS the focus.
    mount(true)
    await waitFor(() => expect(screen.getByTestId('project-settings-name')).toBe(document.activeElement as HTMLElement))
    cleanup()

    // Without it (项目设置 / the gear): NO autofocus of ours — the input is
    // rendered but the focus is left to the host dialog's own default.
    mount(undefined)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    expect(screen.getByTestId('project-settings-name')).not.toBe(document.activeElement as HTMLElement)
  })
})

describe('ProjectTabSidebar settings dirty confirm (POO-393 U4)', () => {
  async function openDirtyDialog() {
    const rendered = await renderSidebar()
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    // Dirty the draft (name change) — the view mirrors the flip up.
    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '改名未保存' } })
    return rendered
  }

  it('干净弹窗点 X：直接关，不弹确认', async () => {
    await renderSidebar()
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())

    fireEvent.click(document.querySelector('[data-slot="dialog-close"]')!)
    await waitFor(() => expect(screen.queryByTestId('project-settings-view')).toBeNull())
    expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull()
  })

  it('脏弹窗点 X：弹「放弃未保存的修改？」；放弃 → 关且不保存（无 pm:updateProject）', async () => {
    const { harness } = await openDirtyDialog()
    fireEvent.click(document.querySelector('[data-slot="dialog-close"]')!)

    const confirm = await screen.findByTestId('project-settings-dirty-confirm')
    expect(confirm.textContent).toContain('放弃未保存的修改？')
    expect(confirm.textContent).toContain('设置尚未保存，确定要放弃吗？')

    // 放弃 = the destructive confirm button.
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull())
    await waitFor(() => expect(screen.queryByTestId('project-settings-view')).toBeNull())
    // Discard never writes.
    expect(harness.updateCalls).toHaveLength(0)
  })

  it('脏弹窗点 X：继续编辑 → 确认框关、设置弹窗留在屏上（草稿保留）', async () => {
    await openDirtyDialog()
    fireEvent.click(document.querySelector('[data-slot="dialog-close"]')!)
    await screen.findByTestId('project-settings-dirty-confirm')

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull())
    // The settings dialog stays open with the dirty draft intact.
    expect(screen.getByTestId('project-settings-view')).toBeTruthy()
    expect((screen.getByTestId('project-settings-name') as HTMLInputElement).value).toBe('改名未保存')
  })

  it('脏弹窗按 Esc：同一确认框（Esc 也经 onOpenChange 收口）', async () => {
    await openDirtyDialog()
    fireEvent.keyDown(screen.getByTestId('project-tab-settings-dialog'), { key: 'Escape' })
    expect(await screen.findByTestId('project-settings-dirty-confirm')).toBeTruthy()
    // 继续编辑 leaves the dialog open.
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull())
    expect(screen.getByTestId('project-settings-view')).toBeTruthy()
  })

  it('脏弹窗外点：同一确认框（outside click 也经 onOpenChange 收口）', async () => {
    await openDirtyDialog()
    fireEvent.pointerDown(document.body)
    expect(await screen.findByTestId('project-settings-dirty-confirm')).toBeTruthy()
  })

  it('保存成功 → 重开 → 弄脏 → Esc：弹「放弃未保存的修改？」（justSaved 闩不得泄漏到下一次用户关闭）', async () => {
    const { harness } = await renderSidebar()
    harness.updateResponse = {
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
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '华东区主资料库' } })
    fireEvent.click(screen.getByTestId('project-settings-save'))
    await waitFor(() => expect(screen.queryByTestId('project-settings-view')).toBeNull())

    // Reopen on the saved project and dirty the draft again. One real-timer
    // tick lets the remounted view's dirty flip reach the sidebar before Esc
    // (same act-settle idiom the POO-269 harness uses above).
    fireEvent.click(screen.getByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '重开后再弄脏' } })
    // One plain real-timer tick lets the REMOUNTED view's dirty flip reach
    // the sidebar before Esc — the two-level onDirtyChange propagation needs
    // a macrotask here (an act-wrapped settle does not flush it).
    await new Promise(resolve => setTimeout(resolve, 30))
    fireEvent.keyDown(screen.getByTestId('project-tab-settings-dialog'), { key: 'Escape' })
    // Esc must hit the dirty confirm — a silent close would drop the edits.
    expect(await screen.findByTestId('project-settings-dirty-confirm')).toBeTruthy()
    // 负载预算：共享开发机高负载（load≥5.7）下，本用例串联的多个 waitFor/act
    // 真实定时器周期会超过默认 5s 用例预算（发版门禁三连红；单文件复跑与
    // 专项低负载 isolated sweep 恒绿），放宽到 20s——断言与等待语义不变。
  }, 20000)

  it('POO-393 review (C)：saving 中按 Esc —— 弹窗保持打开、不弹放弃确认（保存中冻结全部关闭路径）', async () => {
    const { harness } = await renderSidebar({}, { holdUpdate: true })
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '保存中改名' } })
    fireEvent.click(screen.getByTestId('project-settings-save'))
    await waitFor(() => expect(harness.updateCalls).toHaveLength(1))
    // The save is in flight — the view shows its saving indicator.
    await waitFor(() => expect(screen.getByTestId('project-settings-saving')).toBeTruthy())

    // Esc mid-save: neither close nor ask 放弃 — the window stays.
    await new Promise(resolve => setTimeout(resolve, 30))
    fireEvent.keyDown(screen.getByTestId('project-tab-settings-dialog'), { key: 'Escape' })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull()
    expect(screen.getByTestId('project-settings-view')).toBeTruthy()
    expect(screen.getByTestId('project-settings-saving')).toBeTruthy()

    // The save lands → the save path closes the dialog directly (still no confirm).
    harness.releaseUpdate()
    await waitFor(() => expect(screen.queryByTestId('project-settings-view')).toBeNull())
    expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull()
  }, 20000)

  it('保存路径不弹确认：保存成功直接关（不经 onOpenChange）', async () => {
    const { harness } = await renderSidebar()
    harness.updateResponse = {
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
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '华东区主资料库' } })
    fireEvent.click(screen.getByTestId('project-settings-save'))

    await waitFor(() => expect(harness.updateCalls).toHaveLength(1))
    await waitFor(() => expect(screen.queryByTestId('project-settings-view')).toBeNull())
    // No dirty confirm ever surfaced on the save path.
    expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull()
  })

  it('POO-393 fix2：保存点下后同帧 Esc —— 受控关闭后不残留孤儿确认框', async () => {
    // The synthetic <10ms frame the real-device walkthrough flagged: 保存点下
    // then Esc in the SAME dispatch frame. The view mirrors `saving` up via a
    // passive effect, so an Esc dispatched before that commit reads a STALE
    // settingsSaving=false, skips the freeze and asks 放弃未保存的修改 — then
    // the save lands and handleSaved's CONTROLLED close takes the dialog down.
    // Nothing owned the already-pending ask: it outlived the dialog as an
    // orphan 放弃确认 over the bare project surface. Human timing never gets
    // there; the harness builds the exact one-frame interleaving — both raw
    // events inside ONE act scope, so React commits them together (fireEvent
    // would flush the saving commit between the two and the freeze would hold).
    const { harness, onProjectSaved } = await renderSidebar({}, { holdUpdate: true })
    harness.updateResponse = {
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
    fireEvent.click(await screen.findByTestId('project-tab-settings'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: '同帧竞态草稿' } })

    // The same frame: click 保存 then Esc, raw-dispatched inside ONE act scope.
    await act(async () => {
      screen.getByTestId('project-settings-save')
        .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      screen.getByTestId('project-tab-settings-dialog')
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })

    // The frame's fingerprints: the save is in flight AND the stale-read ask
    // slipped out alongside it (on the FIXED build this ask still pops — the
    // backstop cancels it when the dialog closes, not at birth; the freeze
    // itself cannot see a saving bit React has not committed yet).
    await waitFor(() => expect(screen.getByTestId('project-settings-saving')).toBeTruthy())
    expect(screen.getByTestId('project-settings-dirty-confirm')).toBeTruthy()

    // The save lands: the controlled close takes the dialog down. The ask
    // must NOT outlive it. (A bounded settle loop, not waitFor — the settle
    // here rides the pm promise's own microtask continuation, which this
    // harness's waitFor never observed in time.)
    harness.releaseUpdate()
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      if (!document.querySelector('[data-testid="project-settings-view"]')
        && onProjectSaved.mock.calls.length > 0) break
    }
    expect(screen.queryByTestId('project-settings-view')).toBeNull()

    // The save wrote once (the save path, never a discard), the host got the
    // fresh project, and — the fix — NO orphan confirm lingers.
    expect(harness.updateCalls).toHaveLength(1)
    expect(onProjectSaved).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(screen.queryByTestId('project-settings-dirty-confirm')).toBeNull()
  })
})

// =============================================================================
// Part E — POO-430 U3 + Fix-C: the home ⋯ menu's settings intent lands here.
// The menu enqueues { projectId, intent: 'settings', nonce } into
// projectPanelIntentAtom and enters the project; THIS sidebar (mounted only
// for the active project tab) PEEKS the matching intent (no clear — Fix-C)
// and opens its settings dialog. Because the atom survives the peek, the
// landing remount re-runs the effect and the dialog is RESTORED — the
// consume-on-read design lost it (POO-430 live journey race).
// =============================================================================

describe('ProjectTabSidebar settings intent peek (POO-430 U3 / Fix-C)', () => {
  it('匹配项目的 settings intent → 弹窗打开、原子保留（peek 不清空，落地重挂载可恢复）', async () => {
    const { getDefaultStore } = await import('jotai')
    const { enqueueProjectPanelIntent, projectPanelIntentAtom } = await import('@/atoms/project-panel-intents')
    const store = getDefaultStore()
    store.set(projectPanelIntentAtom, null)
    await renderSidebar()
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))

    act(() => { enqueueProjectPanelIntent(store, SCOPE.projectId, 'settings') })
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    // POO-430 Fix-C: the intent STAYS pending — the TTL clock, not the
    // consumer, retires it.
    expect(store.get(projectPanelIntentAtom)).toMatchObject({ projectId: SCOPE.projectId, intent: 'settings' })
    store.set(projectPanelIntentAtom, null)
  })

  it('别的项目/别的意图的 intent 不被 peek：弹窗不开、原子原样保留（正当的消费者仍能看到）', async () => {
    const { getDefaultStore } = await import('jotai')
    const { enqueueProjectPanelIntent, projectPanelIntentAtom } = await import('@/atoms/project-panel-intents')
    const store = getDefaultStore()
    store.set(projectPanelIntentAtom, null)
    await renderSidebar()
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))

    act(() => { enqueueProjectPanelIntent(store, 'pj-other', 'settings') })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(screen.queryByTestId('project-settings-view')).toBeNull()
    expect(store.get(projectPanelIntentAtom)?.projectId).toBe('pj-other')

    // A members intent for THIS project is likewise not this consumer's.
    act(() => { enqueueProjectPanelIntent(store, SCOPE.projectId, 'members') })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(screen.queryByTestId('project-settings-view')).toBeNull()
    expect(store.get(projectPanelIntentAtom)?.intent).toBe('members')

    // The matching settings intent still lands after both mismatches.
    act(() => { enqueueProjectPanelIntent(store, SCOPE.projectId, 'settings') })
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    expect(store.get(projectPanelIntentAtom)).toMatchObject({ projectId: SCOPE.projectId, intent: 'settings' })
    store.set(projectPanelIntentAtom, null)
  })

  it('POO-430 Fix-B：focus=name 的 intent（重命名）→ 弹窗打开且名称输入获得焦点', async () => {
    const { getDefaultStore } = await import('jotai')
    const { enqueueProjectPanelIntent, projectPanelIntentAtom } = await import('@/atoms/project-panel-intents')
    const store = getDefaultStore()
    store.set(projectPanelIntentAtom, null)
    await renderSidebar()
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))

    act(() => { enqueueProjectPanelIntent(store, SCOPE.projectId, 'settings', { focus: 'name' }) })
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    // The name input OWNS the focus: the rename entry lands with the caret
    // in the field it renames.
    expect(screen.getByTestId('project-settings-name')).toBe(document.activeElement as HTMLElement)
    expect(store.get(projectPanelIntentAtom)).toMatchObject({ projectId: SCOPE.projectId, intent: 'settings', focus: 'name' })
    store.set(projectPanelIntentAtom, null)
  })

  it('POO-430 Fix-B：不带 focus 的 intent（项目设置）→ 弹窗照常打开（Radix 默认初始焦点行为不变）', async () => {
    // The PLAIN open's observable contract at this level: the dialog opens
    // from the intent, the atom keeps the focus-less intent pending, and
    // nothing of OURS moves the focus. (Radix's own initial focus lands on
    // the first focusable field — the name input — on EVERY open, hint or
    // not; the hint-driven focus is pinned component-level in the
    // ProjectSettingsView case below.)
    const { getDefaultStore } = await import('jotai')
    const { enqueueProjectPanelIntent, projectPanelIntentAtom } = await import('@/atoms/project-panel-intents')
    const store = getDefaultStore()
    store.set(projectPanelIntentAtom, null)
    await renderSidebar()
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))

    act(() => { enqueueProjectPanelIntent(store, SCOPE.projectId, 'settings') })
    await new Promise(resolve => setTimeout(resolve, 200))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    expect(store.get(projectPanelIntentAtom)?.focus).toBeUndefined()
    store.set(projectPanelIntentAtom, null)
  })

  it('弹窗关闭后再次 enqueue（新 nonce）→ 再次打开（nonce 让 effect 重复触发，不闩死）', async () => {
    const { getDefaultStore } = await import('jotai')
    const { enqueueProjectPanelIntent, projectPanelIntentAtom } = await import('@/atoms/project-panel-intents')
    const store = getDefaultStore()
    store.set(projectPanelIntentAtom, null)
    await renderSidebar()
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))

    act(() => { enqueueProjectPanelIntent(store, SCOPE.projectId, 'settings') })
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    // Clean dialog closes straight away (POO-393 U4 path).
    fireEvent.click(document.querySelector('[data-slot="dialog-close"]')!)
    await waitFor(() => expect(screen.queryByTestId('project-settings-view')).toBeNull())

    act(() => { enqueueProjectPanelIntent(store, SCOPE.projectId, 'settings') })
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    expect(store.get(projectPanelIntentAtom)).toMatchObject({ projectId: SCOPE.projectId, intent: 'settings' })
    store.set(projectPanelIntentAtom, null)
  })

  it('POO-430 Fix-C：卸载重挂后同一 intent 再 peek 命中 → 弹窗恢复打开（落地重挂载不再丢面板）', async () => {
    // The Fix-C core at the component level: the first mount peeks + opens;
    // a REMOUNT (the landing re-render that used to lose a consumed panel
    // state) re-peeks the still-pending atom and restores the dialog. The
    // atom is never cleared by the consumer — only the 10s TTL clock or an
    // explicit clear retires it.
    const { getDefaultStore } = await import('jotai')
    const { enqueueProjectPanelIntent, projectPanelIntentAtom } = await import('@/atoms/project-panel-intents')
    const store = getDefaultStore()
    store.set(projectPanelIntentAtom, null)
    await renderSidebar()
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))

    act(() => { enqueueProjectPanelIntent(store, SCOPE.projectId, 'settings') })
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())

    // Tear the sidebar down (the landing remount's unmount) and mount a
    // fresh one against the SAME store — the intent is still pending.
    cleanup()
    expect(screen.queryByTestId('project-settings-view')).toBeNull()
    expect(store.get(projectPanelIntentAtom)).toMatchObject({ projectId: SCOPE.projectId, intent: 'settings' })

    await renderSidebar()
    await waitFor(() => expect(screen.getByTestId('project-tab-name').textContent).toBe('华东区资料库'))
    await waitFor(() => expect(screen.getByTestId('project-settings-view')).toBeTruthy())
    expect(store.get(projectPanelIntentAtom)).toMatchObject({ projectId: SCOPE.projectId, intent: 'settings' })
    store.set(projectPanelIntentAtom, null)
  })
})
