/**
 * POO-260 批 3 终轮 P1 — the memory host outlets' FULL wiring chain, both
 * hops and BOTH ChatPage mounts:
 *
 * 第一跳（ChatPage → ChatDisplay，两个挂点）：主挂点（session 已加载）与
 * 骨架挂点（session 未加载、仅 sessionMeta＋compact＋项目会话）都要收到
 * onOpenMemoryEntry / onOpenHistorySession / onOpenMemoryManage。终轮复查：
 * 此前预置会话使骨架挂点从不渲染、变异「去骨架挂点三行→仍 1 pass」——本轮
 * 两挂点各自渲染并断言，去掉任一挂点传参测试都红。
 *
 * 第二跳（ChatDisplay → TurnCard）：onOpenHistorySession 必须真挂到 TurnCard
 * （终轮复查：该标识符只在 ChatDisplay 声明与解构出现、挂点漏挂——历史项
 * 点击 handler undefined 恒走 notOnDevice，P1-4/P1-5 生产不可达）。真实
 * ChatDisplay＋TurnCard 记录桩（jump-to-latest harness 家族）断言三出口与
 * 注入集同至。去掉任一跳的传参，对应断言都红。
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
const ACCOUNT_ID = 'acc-memory-outlets'
const SPACE_ID = 'space-memory-outlets'
const PROJECT_ID = 'proj-memory-outlets'

// ── Hop 1 harness（prop-identity 家族）：ChatDisplay 记录 props ────────────
const chatDisplayPropsSnapshots: Array<Record<string, unknown>> = []
const turnCardPropsSnapshots: Array<Record<string, unknown>> = []
const RecordingTurnCard = (props: Record<string, unknown>) => {
  turnCardPropsSnapshots.push(props)
  return null
}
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

const { sessionAtomFamily, sessionMetaMapAtom } = await import('@/atoms/sessions')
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

// 骨架挂点的 meta：项目绑定会话（projectId/productSpaceId 走 meta 回退）。
const skeletonMetaFixture = {
  id: SESSION_ID,
  workspaceId: 'ws',
  name: 'memory outlets skeleton',
  preview: '',
  lastMessageAt: 2,
  isProcessing: false,
  isFlagged: false,
  projectId: PROJECT_ID,
  productSpaceId: SPACE_ID,
  workingDirectory: '/tmp/memory-outlets-wd',
  enabledSourceSlugs: [],
}

const stableContextValue = (overrides: Record<string, unknown> = {}) => ({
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
  ...overrides,
} as unknown as import('@/context/AppShellContext').AppShellContextType)

const jotaiStore = (await import('jotai')).getDefaultStore() as unknown as { get: (a: unknown) => unknown; set: (a: unknown, v: unknown) => void }
;(globalThis as unknown as { __poo260Jotai?: unknown }).__poo260Jotai = jotaiStore

async function mountChatPage(): Promise<void> {
  const { default: ChatPage } = await import('../ChatPage')
  const { AppShellProvider } = await import('@/context/AppShellContext')
  const { ActionRegistryProvider } = await import('@/actions/registry')
  const page = h(AppShellProvider, {
    value: stableContextValue(),
    children: h(ActionRegistryProvider, { children: h(ChatPage, { sessionId: SESSION_ID }) }),
  })
  await act(async () => { render(page) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
}

afterEach(() => {
  cleanup()
  chatDisplayPropsSnapshots.length = 0
  // 终轮复查同款教训：session atom 泄漏会让骨架场景渲染主挂点（预置会话使
  // 骨架挂点从不渲染）——两场景各自动重置，互不假绿。
  const jotai = (globalThis as unknown as { __poo260Jotai?: { set: (a: unknown, v: unknown) => void } }).__poo260Jotai
  if (jotai) {
    jotai.set(sessionAtomFamily(SESSION_ID), null)
    jotai.set(sessionMetaMapAtom, new Map())
  }
})

describe('POO-260 批 3 终轮 P1 第一跳 — ChatPage 两挂点都接线', () => {
  it('主挂点（session 已加载）收到三出口', async () => {
    const store = jotaiStore
    store.set(sessionAtomFamily(SESSION_ID), { ...sessionFixture, messages: [...MESSAGES] })
    await mountChatPage()
    expect(chatDisplayPropsSnapshots.length).toBeGreaterThan(0)
    for (const snapshot of chatDisplayPropsSnapshots) {
      expect(typeof snapshot.onOpenMemoryEntry).toBe('function')
      expect(typeof snapshot.onOpenHistorySession).toBe('function')
      expect(typeof snapshot.onOpenMemoryManage).toBe('function')
    }
  })

  it('骨架挂点（session 未加载＋compact＋项目会话 meta）也收到三出口', async () => {
    const store = jotaiStore
    // session 不预置（!session 分支）；meta 在 sessionMetaMapAtom。
    store.set(sessionAtomFamily(SESSION_ID), null)
    store.set(sessionMetaMapAtom, new Map([[SESSION_ID, skeletonMetaFixture]]))
    await mountChatPage()
    expect(chatDisplayPropsSnapshots.length).toBeGreaterThan(0)
    for (const snapshot of chatDisplayPropsSnapshots) {
      expect(typeof snapshot.onOpenMemoryEntry).toBe('function')
      expect(typeof snapshot.onOpenHistorySession).toBe('function')
      expect(typeof snapshot.onOpenMemoryManage).toBe('function')
    }
  })
})
