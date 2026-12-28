/**
 * POO-421 B2 (review H1 + M2) — at the ChatPage level, a pure session-object
 * IDENTITY swap (content unchanged — the shape every streamed text commit
 * produces) must not change the identity of ANY prop ChatPage hands to
 * ChatDisplay.
 *
 * H1 regression: `handleWorkingDirectoryChange` was keyed on `[session]`, so
 * every streamed text commit re-created it, flowed into ChatDisplay's
 * `inputProps` memo deps and re-rendered the memoized composer per delta.
 * M2 is the same assertion for the whole prop surface (one unstable callback
 * defeats the isolation for the composer). The `session` prop itself is the
 * ONE excluded key — its identity change IS the trigger under test, and
 * ChatDisplay re-derives composer inputs from primitives (`session?.…`).
 *
 * Harness family: ChatDisplay.static-siblings.isolated.ts — ChatDisplay is
 * mocked to a prop-recording stub because this test pins ChatPage's OUTPUT
 * identity, not ChatDisplay's internals. Session data rides the REAL jotai
 * default store (sessionAtomFamily), so the swap below is the production
 * mechanism (an atom write, not a prop change). Run per-file:
 * `bun test ./apps/electron/src/renderer/pages/__tests__/ChatPage.prop-identity.isolated.ts`
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { createElement: h } = React
const { render, cleanup, act, waitFor } = await import('@testing-library/react')

const noop = () => {}
const SESSION_ID = 'sess-prop-identity'

// --- Boundaries (same recipe as the static-siblings harness) ----------------
// Every ChatDisplay render records its full prop object.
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
// The library never mounts here (non-project session); drop its import graph.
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
// ThemeContext reads the bundled theme JSON via Vite's import.meta.glob,
// which bun's test runtime does not implement (same as the MainContentPanel
// harness) — stub the hook surface instead.
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, resolvedMode: 'light', shikiTheme: '' }),
  useOptionalTheme: () => undefined,
}))

// --- electronAPI: only what ChatPage's mount effects and the assertion touch
const sessionCommandCalls: Array<{ sessionId: string; command: Record<string, unknown> }> = []
const { sessionAtomFamily } = await import('@/atoms/sessions')
window.electronAPI = {
  getRuntimeEnvironment: () => 'electron',
  getWindowFocusState: async () => true,
  onWindowFocusChange: () => () => {},
  sessionCommand: async (sessionId: string, command: Record<string, unknown>) => {
    sessionCommandCalls.push({ sessionId, command })
    return { success: true }
  },
} as unknown as typeof window.electronAPI

// --- Fixtures ----------------------------------------------------------------
const MESSAGES = [
  { id: 'u1', role: 'user' as const, content: 'question', timestamp: 1, isIntermediate: false, isStreaming: false },
  { id: 'a1', role: 'assistant' as const, content: 'answer', timestamp: 2, isIntermediate: false, isStreaming: false },
]
const sessionFixture = {
  id: SESSION_ID,
  workspaceId: 'ws',
  workspaceName: 'Test workspace',
  name: 'prop identity session',
  lastMessageAt: 2,
  messageCount: 2,
  isProcessing: false,
  hidden: false,
  workingDirectory: '/tmp/prop-identity-wd',
  enabledSourceSlugs: [],
  messages: MESSAGES,
} as import('../../../shared/types').Session

// The AppShell context: ONE module-level literal — every field identity-stable
// for the whole test (the real useSessionOptionsFor reads sessionOptions from
// here and falls back to defaultSessionOptions, both stable).
const stableContextValue = {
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
  // POO-467 (A5): the clear half of the viewing report — the shell-owned
  // token CAS clear (registration token carried with every clear).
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
  sessionCommandCalls.length = 0
})

describe('POO-421 B2 review H1/M2 — ChatPage prop identity across a session identity swap', () => {
  it('replacing the session object (content equal) keeps every ChatDisplay prop identity-stable; the working-directory handler still targets this sessionId', async () => {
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
    // Let the mount effects settle: the messages load rewrites the session
    // atom ONE more time (merged session), draft hydration and focus effects
    // resolve. The baseline snapshot is the LAST render before the swap.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    expect(chatDisplayPropsSnapshots.length).toBeGreaterThan(0)
    const baselineIndex = chatDisplayPropsSnapshots.length
    const before = chatDisplayPropsSnapshots[baselineIndex - 1]

    // THE SWAP: a new session object with EQUAL content (full nested identity
    // churn via JSON round-trip — exactly what a streamed commit produces).
    const current = store.get(sessionAtomFamily(SESSION_ID))
    expect(current).toBeTruthy()
    const swapped = JSON.parse(JSON.stringify(current)) as import('../../../shared/types').Session
    await act(async () => {
      store.set(sessionAtomFamily(SESSION_ID), swapped)
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    await waitFor(() => expect(chatDisplayPropsSnapshots.length).toBeGreaterThan(baselineIndex))
    const after = chatDisplayPropsSnapshots[chatDisplayPropsSnapshots.length - 1]

    // The trigger really happened: new identity, equal content.
    expect(after.session).not.toBe(before.session)
    expect(JSON.stringify(after.session)).toBe(JSON.stringify(before.session))

    // THE CONTRACT: same prop surface, and every prop except the swapped
    // session object keeps its identity (Object.is).
    const beforeKeys = Object.keys(before).sort()
    const afterKeys = Object.keys(after).sort()
    expect(afterKeys).toEqual(beforeKeys)
    const unstable = beforeKeys.filter(key => key !== 'session' && !Object.is(before[key], after[key]))
    expect(unstable).toEqual([])

    // H1 functionally: the handler survived the swap and still targets THIS
    // page's sessionId.
    const handler = before.onWorkingDirectoryChange as (path: string) => Promise<void>
    expect(typeof handler).toBe('function')
    expect(handler).toBe(after.onWorkingDirectoryChange as (path: string) => Promise<void>)
    await act(async () => { await handler('/tmp/next-dir') })
    expect(sessionCommandCalls).toEqual([
      { sessionId: SESSION_ID, command: { type: 'updateWorkingDirectory', dir: '/tmp/next-dir' } },
    ])
  })
})
