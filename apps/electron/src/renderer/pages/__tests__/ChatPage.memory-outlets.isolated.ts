/**
 * POO-260 批 3 复查 P0 — the ChatPage host outlets for the memory chat face
 * must actually REACH ChatDisplay: onOpenMemoryEntry / onOpenHistorySession /
 * onOpenMemoryManage passed at BOTH ChatDisplay mounts. 复查实况：三个出口只
 * 定义未接线（全仓无传参点）→ the references row rendered disabled、the
 * notOnDevice branch never appeared、the notice's manage entry never rendered.
 *
 * Harness family: ChatPage.prop-identity.isolated.ts — ChatDisplay mocked to
 * a prop-recording stub (this test pins ChatPage's OUTPUT wiring, not
 * ChatDisplay's internals). Mutation check: deleting the three props from
 * either mount turns this red.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/pages/__tests__/ChatPage.memory-outlets.isolated.ts`
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { createElement: h } = React
const { render, cleanup, act } = await import('@testing-library/react')

const noop = () => {}
const SESSION_ID = 'sess-memory-outlets'

// --- Boundaries (same recipe as the prop-identity harness) -------------------
const chatDisplayPropsSnapshots: Array<Record<string, unknown>> = []
const CaptureChatDisplay = React.forwardRef(function CaptureChatDisplay(
  props: Record<string, unknown>,
  _ref: unknown,
) {
  chatDisplayPropsSnapshots.push(props)
  return null
})
mock.module('@/components/app-shell/ChatDisplay', () => ({
  ChatDisplay: CaptureChatDisplay,
}))
mock.module('@/components/project-context/ProjectFileLibrary', () => ({
  ProjectFileLibrary: () => null,
}))
mock.module('@/lib/perf', () => ({
  rendererPerf: { startSessionSwitch: noop, markSessionSwitch: noop, endSessionSwitch: noop },
}))
const stableTranslate = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stableTranslate, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, resolvedMode: 'light', shikiTheme: '' }),
  useOptionalTheme: () => undefined,
}))

const { sessionAtomFamily } = await import('@/atoms/sessions')
window.electronAPI = {
  getRuntimeEnvironment: () => 'electron',
  getWindowFocusState: async () => true,
  onWindowFocusChange: () => () => {},
  sessionCommand: async () => ({ success: true }),
} as unknown as typeof window.electronAPI

const MESSAGES = [
  { id: 'u1', role: 'user' as const, content: 'question', timestamp: 1, isIntermediate: false, isStreaming: false },
  { id: 'a1', role: 'assistant' as const, content: 'answer', timestamp: 2, isIntermediate: false, isStreaming: false },
]
const sessionFixture = {
  id: SESSION_ID,
  workspaceId: 'ws',
  workspaceName: 'Test workspace',
  name: 'memory outlets session',
  lastMessageAt: 2,
  messageCount: 2,
  isProcessing: false,
  hidden: false,
  workingDirectory: '/tmp/memory-outlets-wd',
  enabledSourceSlugs: [],
  messages: MESSAGES,
} as import('../../../shared/types').Session

const stableContextValue = { /* same identity-stable literal family as prop-identity */
  activeWorkspaceId: 'ws',
  workspaces: [{ id: 'ws', name: 'Test workspace', rootPath: '/tmp/ws-root' }],
  llmConnections: [],
  workspaceDefaultLlmConnection: null,
  chatAccessStatus: null,
  onRetryAiConfigSync: noop,
  onRecheckBilling: noop,
  billingRecheckPending: false,
  onSendMessage: noop,
  onOpenFile: noop,
  onOpenUrl: noop,
  onRespondToPermission: noop,
  onRespondToCredential: noop,
  onRespondToQuestion: noop,
  onMarkSessionRead: noop,
  onMarkSessionUnread: noop,
  onSetActiveViewingSession: noop,
  onClearActiveViewingSession: noop,
  getDraft: () => undefined,
  hydrateDraftAttachments: async () => {},
  onInputChange: noop,
  onAttachmentsChange: noop,
  enabledSources: [],
  skills: [],
  labels: [],
  onSessionLabelsChange: noop,
  enabledModes: [],
  sessionStatuses: [],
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
  isSessionListOverlayMode: false,
  isSessionListOverlayOpen: false,
  isSessionListRestoreDisabled: false,
  onToggleSessionListOverlay: noop,
  onRestoreSessionList: noop,
  onSessionListHoverEnter: noop,
  onSessionListHoverLeave: noop,
  sessionListSearchQuery: '',
  isSearchModeActive: false,
  chatDisplayRef: React.createRef(),
  onChatMatchInfoChange: noop,
  isFocusedPanel: true,
  filePreview: null,
  filePreviewVisible: false,
  sessionOptions: new Map(),
  onSessionOptionsChange: noop,
  pendingPermissions: new Map(),
  pendingCredentials: new Map(),
  pendingQuestions: new Map(),
  pendingPlanModeRequests: new Map(),
} as unknown as import('@/context/AppShellContext').AppShellContextType

afterEach(() => {
  cleanup()
  chatDisplayPropsSnapshots.length = 0
})

describe('POO-260 批 3 复查 P0 — ChatPage 记忆面三出口接线', () => {
  it('两个 ChatDisplay 渲染点都收到三个函数出口（去掉任一传参即红）', async () => {
    const { default: ChatPage } = await import('../ChatPage')
    const { AppShellProvider } = await import('@/context/AppShellContext')
    const { ActionRegistryProvider } = await import('@/actions/registry')
    const store = (await import('jotai')).getDefaultStore()

    const page = h(AppShellProvider, {
      value: stableContextValue,
      children: h(ActionRegistryProvider, { children: h(ChatPage, { sessionId: SESSION_ID }) }),
    })

    await act(async () => {
      store.set(sessionAtomFamily(SESSION_ID), { ...sessionFixture, messages: [...MESSAGES] })
      render(page)
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })

    expect(chatDisplayPropsSnapshots.length).toBeGreaterThan(0)
    // 每个渲染点的三出口都必须是函数（P0：只定义未接线时这里是 undefined）。
    const wired = chatDisplayPropsSnapshots.filter(snapshot =>
      typeof snapshot.onOpenMemoryEntry === 'function'
      && typeof snapshot.onOpenHistorySession === 'function'
      && typeof snapshot.onOpenMemoryManage === 'function')
    expect(wired.length).toBe(chatDisplayPropsSnapshots.length)
    // 语义抽检：条目出口打开管理 tab（openMemoryTabAtom 单例写入）。
    const { activeTabIdAtom } = await import('@/atoms/tab-browser')
    const entryOpen = wired[0]!.onOpenMemoryEntry as (entryId: string) => void
    await act(async () => { entryOpen('e-1') })
    expect(store.get(activeTabIdAtom)).toBe('memory')
  })
})
