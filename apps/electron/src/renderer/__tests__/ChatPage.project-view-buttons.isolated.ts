/** POO-221 T'' (POO-261, POO-328 revision): ChatPage wiring for the project
 * view controls.
 *
 * - D2 (D1): on a DESKTOP project session the single 文件 icon button
 *   (pc-view-buttons / pc-tab-files) rides the header's right cluster and the
 *   tab strip (pc-tabs) disappears; compact mode keeps the 消息/文件 strip and
 *   gets no icon cluster. Esc (view.projectContextBack) returns to messages
 *   from a non-default view.
 * - D7: with the shell in session-list-overlay mode a「列表」toggle rides the
 *   header's startActions (same handler as ⌘B); without the mode it is gone.
 * - D9: pure focus mode hides the whole header — no focus toggle, no view
 *   buttons; leaving focus brings them back.
 *
 * Harness pattern follows ChatPage.sync-banner.isolated.ts: heavy subtrees
 * stubbed at the module edge; PanelHeader is replaced by a stub that DOES
 * render its startActions/actions slots (that is exactly what is under
 * test); @/actions is mocked to capture useAction registrations so enabled()
 * and handler() can be asserted directly. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, forwardRef, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { atom } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { Session } from '../../shared/types'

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

class DOMMatrixStub {
  a = 1; b = 0; c = 0; d = 1; e = 0; f = 0
  multiply = () => this
  static fromMatrix = () => new DOMMatrixStub()
}
;(globalThis as unknown as Record<string, unknown>).DOMMatrix = DOMMatrixStub
;(globalThis as unknown as Record<string, unknown>).Path2D = class Path2DStub {
  moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {} arc() {}
  arcTo() {} rect() {} ellipse() {} closePath() {} addPath() {}
}
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
// POO-327: capture toasts — the share-success test asserts the success
// message fires while the view STAYS on messages. A Proxy so any toast.*
// method reached elsewhere in the graph stays callable.
const toastCalls: Array<{ method: string; message: string }> = []
mock.module('sonner', () => ({
  toast: new Proxy({}, {
    get: (_target, method: string) => (message: string) => { toastCalls.push({ method, message }) },
  }),
}))
mock.module('@/components/app-shell/input/InputContainer', () => ({
  InputContainer: (props: Record<string, unknown>) =>
    createElement('div', { 'data-testid': 'input-container-stub', 'data-disabled': String(props.disabled ?? 'false') }),
}))
mock.module('@/components/app-shell/ActiveOptionBadges', () => ({
  // POO-221 (4f3dc7c14): ChatInputZone also imports the toolbar-slot exports —
  // the stub must carry the module's full import surface. With
  // showOptionBadges=false none of the slot components render, and a null
  // badge resolution is guarded by `toolbarState &&`.
  ActiveOptionBadges: () => createElement('div', { 'data-testid': 'active-option-badges-stub' }),
  resolveSessionStateBadge: () => null,
  StateBadge: () => null,
  SessionInfoButton: () => null,
  PermissionModeDropdown: () => null,
}))
// ThemeContext reads import.meta.glob (Vite-only) at module scope — stub it
// the same way the sync-banner harness does.
const themeContextStub = {
  mode: 'light', colorTheme: 'default', font: 'system',
  setMode: () => {}, setColorTheme: () => {}, setFont: () => {},
  activeWorkspaceId: null, workspaceColorTheme: null, setWorkspaceColorTheme: () => {},
  resolvedMode: 'light', systemPreference: 'light', effectiveColorTheme: 'default',
  themeLoadError: null, presetTheme: null, resolvedTheme: {}, isDark: false,
  isScenic: false, shikiTheme: 'github-light', shikiConfig: {}, loaded: true,
}
mock.module('@/context/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children?: unknown }) => children ?? null,
  useTheme: () => themeContextStub,
  useOptionalTheme: () => themeContextStub,
}))
mock.module('@/hooks/useTheme', () => ({
  useTheme: () => ({
    theme: {}, defaultTheme: {}, shikiTheme: 'github-light', shikiConfig: {},
    presetTheme: null, isDark: false, isScenic: false,
  }),
}))
mock.module('@/lib/perf', () => ({
  rendererPerf: { startSessionSwitch: () => {}, markSessionSwitch: () => {}, endSessionSwitch: () => {} },
}))

// Session atoms: no metadata — the fixture session itself is what ChatPage
// sees (useSession below), the Esc guard reads `sessionMeta?.isProcessing`
// as undefined → false.
const realSessionAtoms = await import('@/atoms/sessions')
mock.module('@/atoms/sessions', () => ({
  ...realSessionAtoms,
  loadedSessionsAtom: atom(new Set<string>()),
  sessionMetaMapAtom: atom(new Map()),
  ensureSessionMessagesLoadedAtom: atom(null, async (_get: unknown, _set: unknown, sessionId: string) => ({ id: sessionId })),
  forceSessionMessagesReloadAtom: atom(null, async (_get: unknown, _set: unknown, sessionId: string) => ({ id: sessionId })),
}))

// POO-221: capture useAction registrations — the latest entry per actionId
// reflects the component's CURRENT closure, so enabled() can be called
// directly to assert the Esc gating. ChatPage is the only importer of
// '@/actions' in this harness graph.
type CapturedAction = { actionId: string; handler: () => void; options?: { enabled?: () => boolean } }
const capturedActions: CapturedAction[] = []
mock.module('@/actions', () => ({
  ActionRegistryProvider: ({ children }: { children?: unknown }) => children ?? null,
  useActionRegistry: () => { throw new Error('no ActionRegistryProvider in this harness') },
  useOptionalActionRegistry: () => null,
  useAction: (actionId: string, handler: () => void, options?: { enabled?: () => boolean }) => {
    capturedActions.push({ actionId, handler, options })
  },
}))

// POO-205 Q2: a project session = session.projectId + an ENTERPRISE active
// space. Structural stub — ChatPage reads only these fields.
const PRODUCT_SPACE_STUB = {
  accountId: 'account-1',
  activeProductSpace: {
    kind: 'enterprise',
    productSpaceId: 'space-1',
    enterpriseId: 'ent-1',
    name: '项目空间',
    role: 'member',
  },
}
mock.module('@/context/ProductSpaceContext', () => ({
  ProductSpaceProvider: ({ children }: { children?: unknown }) => children ?? null,
  useProductSpaceContext: () => PRODUCT_SPACE_STUB,
  useOptionalProductSpaceContext: () => PRODUCT_SPACE_STUB,
  // POO-301: the project home IconButton pulls the TabShell/@polo-ai-ui chain,
  // whose real modules import this export — the partial mock must carry it.
  useProductSpaceAppLaunchHandoff: () => null,
}))

// PanelHeader stub that renders BOTH action slots and the breadcrumb prefix —
// their contents are what this test asserts on.
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: (props: Record<string, unknown>) => createElement('div', { 'data-testid': 'panel-header-stub' },
    props.titlePrefix
      ? createElement('span', { 'data-testid': 'panel-header-title-prefix' }, String(props.titlePrefix))
      : null,
    createElement('div', { 'data-testid': 'panel-header-start-actions' }, props.startActions as ReactNode),
    createElement('div', { 'data-testid': 'panel-header-actions' }, props.actions as ReactNode),
  ),
}))
mock.module('@/components/app-shell/SessionMenu', () => ({ SessionMenu: () => null }))
mock.module('@/components/app-shell/CompactSessionMenu', () => ({ CompactSessionMenu: () => null }))
mock.module('@/components/app-shell/SessionInfoPopover', () => ({ SessionInfoPopover: () => null }))
mock.module('@/components/ui/rename-dialog', () => ({ RenameDialog: () => null }))
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
mock.module('@/components/ui/styled-dropdown', () => ({
  StyledDropdownMenuContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  StyledDropdownMenuItem: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  StyledDropdownMenuSeparator: () => createElement('div', null),
}))
// The 文件 content pane — mounted on a non-messages tab flip, module graph
// too heavy for this harness (same substitution the empty-state harness
// applies).
mock.module('@/components/project-context/ProjectFileLibrary', () => ({
  ProjectFileLibrary: () => createElement('div', { 'data-testid': 'pc-library-stub' }),
}))
// POO-327: the share dialog's own behavior belongs to
// ShareToProjectDialog.isolated — here a structural stub exposes the onShared
// callback as a button so the post-success navigation test can fire it
// deterministically (the real dialog calls onShared only when EVERY item
// succeeded).
mock.module('@/components/project-context/ShareToProjectDialog', () => ({
  ShareToProjectDialog: (props: { onShared?: (shared: Array<{ id: string }>) => void }) =>
    createElement('button', {
      type: 'button',
      'data-testid': 'share-dialog-stub-shared',
      onClick: () => props.onShared?.([{ id: 'asset-1' }]),
    }),
}))
// POO-327: the corner 返回首页 button only renders in the corner form
// (projectCornerHomeHost='panel'); the real one pulls the TabShell context —
// outside this harness's graph. The stub carries the same testid so the
// start-cluster ORDER assertion is meaningful (the button's own click
// contract is POO-301's business, covered by the empty-state harness).
mock.module('@/components/app-shell/project-corner-home', () => ({
  ProjectTabHomeButton: () => createElement('button', { type: 'button', 'data-testid': 'project-home-button' }),
}))

// Real ChatInputZone — loaded before the ChatDisplay shim so the shim's
// factory can forward into it at ChatPage's import time (same as the
// sync-banner harness).
const { ChatInputZone } = await import('../components/app-shell/input/ChatInputZone')
type ChatInputStatusBanner = import('../components/app-shell/input/ChatInputZone').ChatInputStatusBanner

mock.module('@/components/app-shell/ChatDisplay', () => ({
  ChatDisplay: forwardRef(function ChatDisplayShim(props: Record<string, unknown>) {
    return createElement(ChatInputZone, {
      sessionId: String((props.session as { id: string }).id),
      showOptionBadges: false,
      statusBanner: (props.inputStatusBanner ?? null) as ChatInputStatusBanner | null,
      inputProps: {
        placeholder: '',
        disabled: props.disabled === true,
        currentModel: String(props.currentModel ?? ''),
        onSubmit: () => {},
        onInputChange: () => {},
      },
    })
  }),
}))

/** Mutable fixtures — each test pins session shape and context flags. */
const PROJECT_SESSION = {
  id: 'poo221-project-session',
  workspaceId: 'ws-poo221',
  name: '项目会话',
  messages: [],
  messageCount: 0,
  sessionStatus: 'todo',
  projectId: 'pj-1',
  productSpaceId: 'space-1',
} as unknown as Session

const PLAIN_SESSION = {
  id: 'poo221-plain-session',
  workspaceId: 'ws-poo221',
  name: '普通会话',
  messages: [],
  messageCount: 0,
  sessionStatus: 'todo',
} as unknown as Session

/** POO-249 PROJ-UI-06: the SKELETON branch's session id — metadata exists
 * (messages still loading) but the session itself is not loaded yet. */
const SKELETON_SESSION = {
  id: 'poo221-skeleton-session',
  workspaceId: 'ws-poo221',
  name: '加载中会话',
} as unknown as Session

let sessionFixture: Session = PROJECT_SESSION
/** When true, useSession returns undefined for the skeleton id (session not
 * loaded) while its metadata IS in the meta map — ChatPage's skeleton branch. */
let skeletonSessionUnloaded = false
let isCompactMode = false
let isSessionListOverlayMode: boolean | undefined = undefined
let isSessionListOverlayOpen: boolean | undefined = undefined
// POO-327: the corner form (POO-301) — 'panel' renders the 返回首页 button in
// the start cluster; any other value keeps it out.
let projectCornerHomeHost: 'panel' | 'sidebar' | undefined = undefined
let toggleSessionListOverlayCalls = 0
let restoreSessionListCalls = 0
let useRestoreSessionList = false
let sessionListHoverEnterCalls = 0
let sessionListHoverLeaveCalls = 0

const noop = () => {}
const BASE_CONTEXT = {
  activeWorkspaceId: 'ws-poo221',
  llmConnections: [] as unknown[],
  workspaceDefaultLlmConnection: undefined,
  chatAccessStatus: null,
  onRetryAiConfigSync: noop,
  onRecheckBilling: noop,
  billingRecheckPending: false,
  onSendMessage: noop,
  onOpenFile: noop,
  onOpenUrl: noop,
  workspaces: [] as unknown[],
  onRespondToPermission: noop,
  onRespondToCredential: noop,
  onRespondToQuestion: noop,
  onMarkSessionRead: noop,
  onMarkSessionUnread: noop,
  onSetActiveViewingSession: noop,
  getDraft: () => '',
  hydrateDraftAttachments: async () => [],
  onInputChange: noop,
  onAttachmentsChange: noop,
  enabledSources: [] as unknown[],
  skills: [] as unknown[],
  labels: [] as unknown[],
  onSessionLabelsChange: noop,
  enabledModes: [] as unknown[],
  sessionStatuses: [] as unknown[],
  onSessionSourcesChange: noop,
  onRenameSession: noop,
  onFlagSession: noop,
  onUnflagSession: noop,
  onArchiveSession: noop,
  onUnarchiveSession: noop,
  onSessionStatusChange: noop,
  onDeleteSession: noop,
  rightSidebarButton: null,
  leadingAction: null,
  isCompactMode: false,
  sessionListSearchQuery: '',
  isSearchModeActive: false,
  chatDisplayRef: null,
  onChatMatchInfoChange: noop,
  isFocusedPanel: true,
  filePreview: null,
  filePreviewVisible: false,
}

mock.module('@/context/AppShellContext', () => ({
  AppShellProvider: ({ children }: { children?: unknown }) => children ?? null,
  useAppShellContext: () => ({
    ...BASE_CONTEXT,
    isCompactMode,
    projectCornerHomeHost,
    isSessionListOverlayMode,
    isSessionListOverlayOpen,
    onToggleSessionListOverlay: () => { toggleSessionListOverlayCalls += 1 },
    onRestoreSessionList: useRestoreSessionList ? () => { restoreSessionListCalls += 1 } : undefined,
    onSessionListHoverEnter: () => { sessionListHoverEnterCalls += 1 },
    onSessionListHoverLeave: () => { sessionListHoverLeaveCalls += 1 },
  }),
  // Dispatch by id: tests may render the plain session while sessionFixture
  // still points at the project one (beforeEach resets to project). The
  // skeleton id resolves to undefined when its "not yet loaded" flag is set.
  useSession: (id: string) => {
    if (id === PLAIN_SESSION.id) return PLAIN_SESSION
    if (id === SKELETON_SESSION.id && skeletonSessionUnloaded) return undefined
    return sessionFixture
  },
  useSessionOptionsFor: () => ({
    options: { permissionMode: 'ask' },
    setOption: noop,
    setOptions: noop,
    setPermissionMode: noop,
    isSafeModeActive: () => false,
  }),
  usePendingPermission: () => undefined,
  usePendingCredential: () => undefined,
  usePendingQuestion: () => undefined,
}))

// POO-269 UI-2b review: the pm member-line read counter — the personal
// project session must NOT issue it at all (the header has no members entry
// and no roster behind it).
let pmMemberReads = 0
window.electronAPI = {
  getWindowFocusState: async () => true,
  onWindowFocusChange: () => () => {},
  pmListProjectMembers: async () => {
    pmMemberReads += 1
    return {
      contractVersion: 'poo221-harness',
      projectId: 'pj-1',
      members: [
        { accountId: 'account-1', displayName: '李明', role: 'member', createdAt: '2026-11-08T00:00:00.000Z' },
      ],
    }
  },
  // Project sessions may still read the upload ceiling (share-dialog gate);
  // the value itself is not under test.
  pcListCapabilities: async () => ({ limits: { maxUploadBytes: 0 } }),
} as unknown as typeof window.electronAPI

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { setActiveProject } = await import('@/components/projects/projects-bus')
// FIX4: the page tree touches the module-level project-context list caches —
// reset both families before every case (same seam the hook suites use).
const { __resetProjectListCachesForTests } = await import('../components/project-context/useProjectAssets')
const { __resetProjectFactsCacheForTests } = await import('../components/project-context/useProjectFacts')
const { default: ChatPage } = await import('../pages/ChatPage')
// POO-221 D2: the header view buttons carry tooltips — PanelHeaderCenterButton
// wraps them in the @polo-ai/ui Tooltip, which requires a provider ancestor
// (same wrapping the ProjectContextViewButtons harness applies). The real App
// mounts one above ChatPage.
const { TooltipProvider } = await import('@polo-ai/ui')

function lastRegistration(actionId: string): CapturedAction | undefined {
  const matching = capturedActions.filter(entry => entry.actionId === actionId)
  return matching[matching.length - 1]
}

function renderChatPage(sessionId: string) {
  render(createElement(
    TooltipProvider as unknown as (props: { children?: ReactNode }) => ReactElement,
    {},
    createElement(I18nextProvider, { i18n }, createElement(ChatPage, { sessionId })),
  ))
}

beforeEach(async () => {
  cleanup()
  __resetProjectListCachesForTests()
  __resetProjectFactsCacheForTests()
  setActiveProject(null)
  sessionFixture = PROJECT_SESSION
  skeletonSessionUnloaded = false
  isCompactMode = false
  isSessionListOverlayMode = undefined
  isSessionListOverlayOpen = undefined
  projectCornerHomeHost = undefined
  toastCalls.length = 0
  toggleSessionListOverlayCalls = 0
  restoreSessionListCalls = 0
  useRestoreSessionList = false
  sessionListHoverEnterCalls = 0
  sessionListHoverLeaveCalls = 0
  capturedActions.length = 0
  pmMemberReads = 0
  const { getDefaultStore } = await import('jotai')
  const { sessionMetaMapAtom } = await import('@/atoms/sessions')
  getDefaultStore().set(sessionMetaMapAtom, new Map())
  await i18n.changeLanguage('zh-Hans')
})

afterEach(() => {
  setActiveProject(null)
  cleanup()
})

describe('ChatPage × 项目视图按钮（POO-221 D2/D7/D9）', () => {
  it('桌面项目会话：header 右簇有 pc-view-buttons（aria-pressed=false），pc-tabs 消失；点文件后 Esc action 的 enabled 翻真，handler 回消息', () => {
    renderChatPage(PROJECT_SESSION.id)

    // Desktop: the icon cluster replaces the tab strip.
    const group = screen.getByTestId('pc-view-buttons')
    expect(group.getAttribute('role')).toBe('group')
    expect(screen.queryByTestId('pc-tabs')).toBeNull()

    const filesButton = screen.getByTestId('pc-tab-files')
    expect(filesButton.getAttribute('aria-pressed')).toBe('false')
    // POO-328 D1: the facts icon is gone — the merged files page owns it.
    expect(screen.queryByTestId('pc-tab-facts')).toBeNull()

    // Click 文件 → the button flips pressed and the files pane mounts.
    fireEvent.click(filesButton)
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('pc-library-stub')).toBeTruthy()

    // Esc action: now armed — the guard must pass while 文件 is open.
    const back = lastRegistration('view.projectContextBack')
    expect(back).toBeTruthy()
    expect(back!.options?.enabled?.()).toBe(true)

    // Invoke the handler → back to messages: pressed flips off and the
    // guard disarms itself. (act: the handler runs a state update outside
    // React's event system.) The 文件 pane itself stays MOUNTED across tab
    // flips (X6) — returning to messages only flips the wrapper back to
    // its hidden form.
    act(() => { back!.handler() })
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('false')
    expect(lastRegistration('view.projectContextBack')!.options?.enabled?.()).toBe(false)
    expect((screen.getByTestId('pc-library-stub').parentElement as HTMLElement).className).toContain('hidden')
  })

  it('compact 项目会话：保留 pc-tabs，不渲染 pc-view-buttons', () => {
    isCompactMode = true
    renderChatPage(PROJECT_SESSION.id)

    expect(screen.getByTestId('pc-tabs')).toBeTruthy()
    // pc-tab-files still exists here BY DESIGN — the compact tab strip keeps
    // the shared testids; only the icon cluster must be absent.
    expect(screen.queryByTestId('pc-view-buttons')).toBeNull()
  })

  it('非项目会话：pc-tabs 与 pc-view-buttons 都不存在', () => {
    renderChatPage(PLAIN_SESSION.id)

    expect(screen.queryByTestId('pc-tabs')).toBeNull()
    expect(screen.queryByTestId('pc-view-buttons')).toBeNull()
    expect(screen.queryByTestId('pc-tab-files')).toBeNull()
  })

  it('POO-269 UI-2b (D13): 个人项目会话也是项目会话 — 消息/文件/置顶项目面仍在，头部无成员入口，成员线零读取', async () => {
    const enterpriseSpace = PRODUCT_SPACE_STUB.activeProductSpace
    PRODUCT_SPACE_STUB.activeProductSpace = {
      ...enterpriseSpace,
      kind: 'personal',
      enterpriseId: undefined,
    } as unknown as typeof enterpriseSpace
    try {
      renderChatPage(PROJECT_SESSION.id)

      // The project surface survives the personal space (same 消息/文件/置顶
      // tab cluster as an enterprise project session)…
      expect(screen.getByTestId('pc-view-buttons')).toBeTruthy()
      expect(screen.queryByTestId('pc-tabs')).toBeNull()
      // …but the header「成员 N」entry is enterprise-only — a personal
      // project has no member roster to show.
      expect(screen.queryByTestId('pc-members-button')).toBeNull()
      // …and NO pm member-line read may fire behind the personal face
      // (pm:listProjectMembers is the roster wire the header stack feeds on).
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
      expect(pmMemberReads).toBe(0)
    } finally {
      PRODUCT_SPACE_STUB.activeProductSpace = enterpriseSpace
    }
  })

  it('会话列表浮层模式：header 有 ghost 按钮，hover 触发预览，点击优先触发 onRestoreSessionList（缺省回退 onToggleSessionListOverlay）；未传模式则无此钮', () => {
    isSessionListOverlayMode = true
    isSessionListOverlayOpen = false
    useRestoreSessionList = true
    renderChatPage(PLAIN_SESSION.id)

    const toggle = screen.getByTestId('chat-session-list-toggle')
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.getAttribute('aria-label')).toBe('展开并固定会话列表')
    fireEvent.mouseEnter(toggle)
    fireEvent.mouseLeave(toggle)
    expect(sessionListHoverEnterCalls).toBe(1)
    expect(sessionListHoverLeaveCalls).toBe(1)

    fireEvent.click(toggle)
    expect(restoreSessionListCalls).toBe(1)
    expect(toggleSessionListOverlayCalls).toBe(0)

    // Fallback to onToggleSessionListOverlay when onRestoreSessionList is absent.
    cleanup()
    useRestoreSessionList = false
    renderChatPage(PLAIN_SESSION.id)
    fireEvent.click(screen.getByTestId('chat-session-list-toggle'))
    expect(toggleSessionListOverlayCalls).toBe(1)

    // Without the overlay mode the button is absent.
    cleanup()
    isSessionListOverlayMode = undefined
    renderChatPage(PLAIN_SESSION.id)
    expect(screen.queryByTestId('chat-session-list-toggle')).toBeNull()
  })

  it('POO-249 PROJ-UI-08: 专注模式已移除：不渲染 chat-focus-toggle，header 与 pc-view-buttons 始终显示', () => {
    renderChatPage(PROJECT_SESSION.id)

    expect(screen.getByTestId('panel-header-stub')).toBeTruthy()
    expect(screen.queryByTestId('chat-focus-toggle')).toBeNull()
    expect(screen.getByTestId('pc-view-buttons')).toBeTruthy()

    cleanup()
    renderChatPage(PLAIN_SESSION.id)
    expect(screen.getByTestId('panel-header-stub')).toBeTruthy()
    expect(screen.queryByTestId('chat-focus-toggle')).toBeNull()
  })

  it('POO-249 PROJ-UI-02/03: header 按钮默认采用 ghost 样式，激活后高亮；成员按钮只显示数字且无“成员”字样', async () => {
    renderChatPage(PROJECT_SESSION.id)

    const filesBtn = screen.getByTestId('pc-tab-files')
    expect(filesBtn.className).toContain('bg-transparent')
    expect(filesBtn.className).toContain('text-muted-foreground')
    expect(filesBtn.className).toContain('hover:bg-foreground/[0.045]')
    expect(filesBtn.className).not.toContain('bg-background')
    expect(filesBtn.className).not.toContain('opacity-70')

    fireEvent.click(filesBtn)
    expect(filesBtn.className).toContain('bg-accent/10')
    expect(filesBtn.className).toContain('text-accent')
    expect(filesBtn.className).toContain('shadow-tinted')

    const membersBtn = screen.getByTestId('pc-members-button')
    expect(membersBtn.className).toContain('bg-transparent')
    expect(membersBtn.className).toContain('text-muted-foreground')
    expect(membersBtn.className).not.toContain('bg-background')
    expect(membersBtn.className).not.toContain('opacity-70')
    await waitFor(() => expect(membersBtn.textContent).toBe('1'))
    expect(membersBtn.textContent).not.toContain('成员')
    expect(membersBtn.querySelector('[data-user-id]')).toBeNull()
    // POO-269 UI-2b review: the ENTERPRISE project session DOES read the
    // member line — proves the counter works, so the personal 0 is meaningful.
    expect(pmMemberReads).toBeGreaterThan(0)
  })

  it('POO-368 M1 (rule 14): 成员按钮 toggle — 展开态再点一次收起，aria-expanded 翻转，收起后焦点回按钮', async () => {
    renderChatPage(PROJECT_SESSION.id)

    const membersBtn = screen.getByTestId('pc-members-button')
    // Closed at rest: aria-expanded false, ghost style, no panel body.
    expect(membersBtn.getAttribute('aria-expanded')).toBe('false')
    expect(membersBtn.className).toContain('bg-transparent')
    expect(screen.queryByTestId('project-members-roster')).toBeNull()

    // First click OPENS: aria-expanded flips true and the existing expanded
    // highlight branch arms; the roster body mounts (the same button drives
    // push and drawer — the host resolves the form factor, not the entry).
    fireEvent.click(membersBtn)
    expect(membersBtn.getAttribute('aria-expanded')).toBe('true')
    expect(membersBtn.className).toContain('bg-accent/10')
    expect(membersBtn.className).toContain('text-accent')
    await waitFor(() => expect(screen.getByTestId('project-members-roster')).toBeTruthy())

    // Second click on the expanded trigger CLOSES (toggle): aria-expanded
    // flips back, the highlight resets to the ghost face, the body unmounts
    // and focus returns to the button — the hook's P8 close path, driven
    // end-to-end through the real trigger ref.
    fireEvent.click(membersBtn)
    expect(membersBtn.getAttribute('aria-expanded')).toBe('false')
    expect(membersBtn.className).toContain('bg-transparent')
    expect(membersBtn.className).not.toContain('bg-accent/10')
    expect(membersBtn.className).not.toContain('text-accent')
    await waitFor(() => expect(screen.queryByTestId('project-members-roster')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(membersBtn))
  })

  it('POO-249 PROJ-UI-04: 未分享会话隐藏 header 分享按钮；已分享会话显示高亮的已分享选项按钮', () => {
    renderChatPage(PROJECT_SESSION.id)
    expect(screen.queryByLabelText(i18n.t('chat.shareSession') as string)).toBeNull()
    expect(screen.queryByLabelText(i18n.t('chat.sharedSessionOptions') as string)).toBeNull()

    cleanup()
    sessionFixture = {
      ...PROJECT_SESSION,
      sharedUrl: 'https://share.example.com/s/poo249',
    } as unknown as Session
    renderChatPage(PROJECT_SESSION.id)

    const sharedBtn = screen.getByLabelText(i18n.t('chat.sharedSessionOptions') as string)
    expect(sharedBtn).toBeTruthy()
    expect(sharedBtn.className).toContain('bg-accent/10')
    expect(sharedBtn.className).toContain('text-accent')
    expect(sharedBtn.className).toContain('shadow-tinted')
  })

  it('POO-249 PROJ-UI-06: 项目会话 header 渲染「项目名 / 会话名」面包屑前缀（panel-header-title-prefix）', () => {
    renderChatPage(PROJECT_SESSION.id)

    // The loaded-session (main) branch. projectDisplayName falls back to the
    // committed space's name for this fixture (no projectContext snapshot).
    const prefix = screen.getByTestId('panel-header-title-prefix')
    expect(prefix.textContent).toBe('项目空间')
  })

  it('POO-249 PROJ-UI-06: 项目会话骨架分支（会话未加载）同样渲染面包屑前缀', async () => {
    const { getDefaultStore } = await import('jotai')
    const { sessionMetaMapAtom } = await import('@/atoms/sessions')
    getDefaultStore().set(sessionMetaMapAtom, new Map([
      [SKELETON_SESSION.id, {
        id: SKELETON_SESSION.id,
        workspaceId: 'ws-poo221',
        name: '加载中会话',
        lastMessageAt: 0,
        // A project session's metadata: ChatPage derives the project scope
        // from these while the session body is still loading.
        projectId: 'pj-1',
        productSpaceId: 'space-1',
      }],
    ]))
    skeletonSessionUnloaded = true
    renderChatPage(SKELETON_SESSION.id)

    // The skeleton branch (metadata exists, session not loaded) renders the
    // header with the SAME project prefix.
    expect(screen.getByTestId('panel-header-stub')).toBeTruthy()
    const prefix = screen.getByTestId('panel-header-title-prefix')
    expect(prefix.textContent).toBe('项目空间')
  })

  it('POO-249 PROJ-UI-06: 非项目会话不渲染面包屑前缀', () => {
    renderChatPage(PLAIN_SESSION.id)

    expect(screen.getByTestId('panel-header-stub')).toBeTruthy()
    expect(screen.queryByTestId('panel-header-title-prefix')).toBeNull()
  })

  it('POO-249 PROJ-UI-06: activeProject.name 在骨架加载期优先于组织名，且项目改名后实时更新面包屑', async () => {
    const { getDefaultStore } = await import('jotai')
    const { sessionMetaMapAtom } = await import('@/atoms/sessions')
    getDefaultStore().set(sessionMetaMapAtom, new Map([
      [SKELETON_SESSION.id, {
        id: SKELETON_SESSION.id,
        workspaceId: 'ws-poo221',
        name: '加载中会话',
        lastMessageAt: 0,
        projectId: 'pj-1',
        productSpaceId: 'space-1',
      }],
    ]))
    setActiveProject({
      accountId: 'account-1',
      organizationProductSpaceId: 'space-1',
      organizationEnterpriseId: 'ent-1',
      projectId: 'pj-1',
      name: '华东区资料库',
      myRole: 'member',
    })
    skeletonSessionUnloaded = true
    renderChatPage(SKELETON_SESSION.id)

    // Skeleton loading: uses live activeProject.name instead of org name ('项目空间').
    expect(screen.getByTestId('panel-header-title-prefix').textContent).toBe('华东区资料库')

    // Live project rename updates the breadcrumb immediately.
    act(() => {
      setActiveProject({
        accountId: 'account-1',
        organizationProductSpaceId: 'space-1',
        organizationEnterpriseId: 'ent-1',
        projectId: 'pj-1',
        name: '华东区核心资料库',
        myRole: 'member',
      })
    })
    expect(screen.getByTestId('panel-header-title-prefix').textContent).toBe('华东区核心资料库')

    // Loaded session with stale session.projectContext.name also reflects live rename.
    cleanup()
    skeletonSessionUnloaded = false
    sessionFixture = {
      ...PROJECT_SESSION,
      projectContext: { name: '旧项目名' },
    } as unknown as Session
    renderChatPage(PROJECT_SESSION.id)
    expect(screen.getByTestId('panel-header-title-prefix').textContent).toBe('华东区核心资料库')
  })

  // POO-327: the「返回对话」arrow in the header's start cluster.
  it('POO-327: 对话视图没有返回箭头；进文件页后左簇第一个是 pc-back-to-chat（aria=projectContext.backToChat），点击回到消息', () => {
    renderChatPage(PROJECT_SESSION.id)

    // In the conversation view the arrow does not exist at all.
    expect(screen.queryByTestId('pc-back-to-chat')).toBeNull()

    // Enter the files view → the arrow leads the start cluster and its
    // accessible name is the projectContext.backToChat copy.
    fireEvent.click(screen.getByTestId('pc-tab-files'))
    const back = screen.getByTestId('pc-back-to-chat')
    expect(back.getAttribute('aria-label')).toBe(String(i18n.t('projectContext.backToChat')))
    const cluster = back.parentElement as HTMLElement
    expect(Array.from(cluster.children).map(child => (child as HTMLElement).getAttribute('data-testid'))[0]).toBe('pc-back-to-chat')

    // Click → back to messages (same state Esc reaches): the files icon
    // unpresses and the files pane wrapper flips back to hidden.
    fireEvent.click(back)
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('false')
    expect((screen.getByTestId('pc-library-stub').parentElement as HTMLElement).className).toContain('hidden')
    expect(screen.queryByTestId('pc-back-to-chat')).toBeNull()
  })

  it('POO-327: 非项目会话没有返回箭头', () => {
    renderChatPage(PLAIN_SESSION.id)

    expect(screen.queryByTestId('pc-back-to-chat')).toBeNull()
    expect(screen.queryByTestId('pc-tab-files')).toBeNull()
  })

  it('POO-327: 角落形态（projectCornerHomeHost=panel）下顺序 = 返回对话箭头 → 返回首页 → 会话列表开关', () => {
    projectCornerHomeHost = 'panel'
    isSessionListOverlayMode = true
    isSessionListOverlayOpen = false
    renderChatPage(PROJECT_SESSION.id)

    fireEvent.click(screen.getByTestId('pc-tab-files'))

    const cluster = (screen.getByTestId('pc-back-to-chat').parentElement) as HTMLElement
    expect(Array.from(cluster.children).map(child => (child as HTMLElement).getAttribute('data-testid')))
      .toEqual(['pc-back-to-chat', 'project-home-button', 'chat-session-list-toggle'])
  })

  it('POO-327: compact 态不渲染返回箭头', () => {
    isCompactMode = true
    renderChatPage(PROJECT_SESSION.id)

    fireEvent.click(screen.getByTestId('pc-tab-files'))
    expect(screen.queryByTestId('pc-back-to-chat')).toBeNull()
  })

  it('POO-327: 沉淀成功回调后仍停留在消息视图（文件页不出现），并弹成功提示', () => {
    renderChatPage(PROJECT_SESSION.id)

    // The stub dialog fires onShared directly (real dialog: only after EVERY
    // item succeeded).
    fireEvent.click(screen.getByTestId('share-dialog-stub-shared'))

    // Still on messages: the 文件 icon stays unpressed, the files pane
    // wrapper stays hidden, and no arrow exists (not a project content view).
    expect(screen.getByTestId('pc-tab-files').getAttribute('aria-pressed')).toBe('false')
    expect((screen.getByTestId('pc-library-stub').parentElement as HTMLElement).className).toContain('hidden')
    expect(screen.queryByTestId('pc-back-to-chat')).toBeNull()

    // The success toast is the user-visible confirmation (copy unchanged).
    const message = String(i18n.t('projectContext.toast.shared', { count: 1 }))
    expect(toastCalls.some(entry => entry.method === 'success' && entry.message === message)).toBe(true)
  })
})
