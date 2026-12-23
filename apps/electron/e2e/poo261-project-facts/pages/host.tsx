/**
 * poo261-project-facts harness host page: mounts the PRODUCTION ChatPage
 * (messages / files / facts surface) over the fixture electronAPI. The
 * session is seeded through the production atoms before the page mounts;
 * fixture boundaries are the window manager / tab shell / IPC / login state
 * (see README). Every business component under the mounted page is
 * production source. 配方照抄 poo196-project-context 的 chat 装配（去掉
 * home 模式与创建对话框——本 harness 不覆盖首页面）。
 */
import React, { useEffect, useMemo, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Provider as JotaiProvider, createStore, useStore } from 'jotai'
import { Toaster } from 'sonner'
import { TooltipProvider } from '@polo-ai/ui'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { initReactI18next } from 'react-i18next'
import '@/index.css'
import { ThemeProvider, useTheme } from '@/context/ThemeContext'
import { NavigationProvider } from '@/contexts/NavigationContext'
import { FocusProvider } from '@/context/FocusContext'
import { EscapeInterruptProvider } from '@/context/EscapeInterruptContext'
import { DismissibleLayerProvider } from '@/context/DismissibleLayerContext'
import { ModalProvider } from '@/context/ModalContext'
import { ProductSpaceProvider, type ProductSpaceContextValue } from '@/context/ProductSpaceContext'
import { AppShellProvider, type AppShellContextType } from '@/context/AppShellContext'
import { ActionRegistryProvider } from '@/actions'
import { replaceLoadedSessionAtom } from '@/atoms/sessions'
import { projectAssetDraftRefsAtomFamily } from '@/atoms/project-context'
import ChatPage from '@/pages/ChatPage'
import {
  CURRENT_USER_ID,
  PRODUCT_SPACE_ID,
  SESSION_FACTS,
  WORKSPACE_ID,
  productSpaceContextValue,
  sessionsById,
} from '../fixture-data'

await setupI18n([initReactI18next])

const params = new URLSearchParams(window.location.search)
const initialLang = params.get('lang') ?? 'zh-Hans'
const initialTheme = (params.get('theme') ?? 'light') as 'light' | 'dark'
await i18n.changeLanguage(initialLang)
document.documentElement.lang = initialLang

const sendMessageLog: Array<{ sessionId: string; message: string }> = []
const noop = () => {}
const noopAsync = async () => {}
const noopAsyncTrue = async () => true

/** One store, created at module scope so the fixture session is seeded
 * through the production atom write path BEFORE ChatPage mounts. */
const harnessStore = createStore()
for (const session of Object.values(sessionsById)) {
  harnessStore.set(replaceLoadedSessionAtom, session)
}

const spaceContext = productSpaceContextValue as unknown as ProductSpaceContextValue

/** The AppShell boundary: the trusted callbacks ChatPage's tree reads. The
 * shape mirrors poo196's harness shell minus the create-project dialog. */
function ShellHost({ children }: { children: React.ReactNode }) {
  const shellValue = useMemo(() => ({
    workspaces: [{ id: WORKSPACE_ID, name: 'Apollo 项目空间', rootPath: '/tmp/apollo', isDefault: true }],
    activeWorkspaceId: WORKSPACE_ID,
    activeWorkspaceSlug: null,
    llmConnections: [],
    workspaceDefaultLlmConnection: undefined,
    chatAccessStatus: null,
    refreshLlmConnections: noopAsync,
    pendingPermissions: new Map(),
    pendingCredentials: new Map(),
    pendingQuestions: new Map(),
    getDraft: () => '',
    getDraftAttachmentRefs: () => [],
    hydrateDraftAttachments: async () => [],
    enabledSources: [],
    skills: [],
    labels: [],
    sessionStatuses: [],
    enabledModes: ['safe', 'ask', 'allow-all'],
    sessionOptions: new Map(),
    onCreateSession: async () => sessionsById[SESSION_FACTS],
    onCreateEditPopoverSession: async () => sessionsById[SESSION_FACTS],
    onSendMessage: (sessionId: string, message: string) => {
      sendMessageLog.push({ sessionId, message })
    },
    onGetEditPopoverPendingQuestion: async () => null,
    onRenameSession: noop,
    onFlagSession: noop,
    onUnflagSession: noop,
    onArchiveSession: noop,
    onUnarchiveSession: noop,
    onMarkSessionRead: noop,
    onMarkSessionUnread: noop,
    onSetActiveViewingSession: noop,
    onClearActiveViewingSession: noop,
    onSessionStatusChange: noop,
    onDeleteSession: noopAsyncTrue,
    onRespondToPermission: noop,
    onRespondToCredential: noop,
    onRespondToQuestion: noopAsync,
    onOpenFile: noop,
    onOpenUrl: noop,
    onSelectWorkspace: noopAsync,
    onOpenSettings: noop,
    onOpenKeyboardShortcuts: noop,
    onReset: noop,
    onSessionOptionsChange: noop,
    onGoalCommand: noop,
    onInputChange: noop,
    onAttachmentsChange: noop,
    onSessionSourcesChange: noop,
    onSessionLabelsChange: noop,
    isFocusedPanel: true,
    isCompactMode: false,
    currentAdminUser: {
      userId: CURRENT_USER_ID,
      username: 'fixture-lin',
      displayName: '林奕',
    },
  } as unknown as AppShellContextType), [])
  return <AppShellProvider value={shellValue}>{children}</AppShellProvider>
}

/** Exposes harness controls + production-state probes to the orchestrator.
 * The setter rides a component-state ref so a setSession() from the
 * orchestrator actually remounts ChatPage on the target session. */
function HarnessBridge() {
  const store = useStore()
  const theme = useTheme()
  const [sessionId, setSessionId] = useState(SESSION_FACTS)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const api = {
      ready: true,
      sessions: { facts: SESSION_FACTS },
      session: () => sessionId,
      setSession: (id: string) => { setSessionId(id); return true },
      activeSpaceId: () => spaceContext.activeProductSpaceId,
      lang: () => i18n.resolvedLanguage ?? i18n.language,
      setLang: async (next: string) => {
        await i18n.changeLanguage(next)
        return true
      },
      setTheme: (mode: 'light' | 'dark') => theme.setMode(mode),
      theme: () => (theme.isDark ? 'dark' : 'light'),
      t: (key: string, opts?: Record<string, unknown>) => i18n.t(key, opts),
      draftRefs: (id: string) => store.get(projectAssetDraftRefsAtomFamily(id)),
      sendMessageLog,
      q: (selector: string) => Boolean(document.querySelector(selector)),
      count: (selector: string) => document.querySelectorAll(selector).length,
      text: () => document.body.innerText,
      toastText: () => {
        const region = document.querySelector('[data-sonner-toaster]')
        return region ? (region as HTMLElement).innerText : ''
      },
      inputValue: () => {
        const el = document.querySelector('[data-tutorial="chat-input"]') as HTMLElement | null
        return el ? (el.innerText ?? '') : null
      },
      click: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return false
        // Full trusted-shape pointer sequence: Radix triggers select on
        // pointerdown, Radix menu items on click; cover both.
        const rect = el.getBoundingClientRect()
        const base = {
          bubbles: true, cancelable: true, view: window,
          clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2, button: 0,
        }
        el.dispatchEvent(new PointerEvent('pointerdown', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        el.dispatchEvent(new MouseEvent('mousedown', base))
        el.dispatchEvent(new PointerEvent('pointerup', { ...base, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))
        el.dispatchEvent(new MouseEvent('mouseup', base))
        el.click()
        return true
      },
      /** Keyboard activation fallback: Radix triggers/items respond to Enter. */
      pressEnterOn: (selector: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return false
        el.focus()
        const base = { bubbles: true, cancelable: true, view: window, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }
        el.dispatchEvent(new KeyboardEvent('keydown', base))
        el.dispatchEvent(new KeyboardEvent('keyup', base))
        return true
      },
      typeInto: (selector: string, text: string) => {
        const el = document.querySelector(selector) as HTMLElement | null
        if (!el) return false
        el.focus()
        document.execCommand('insertText', false, text)
        return true
      },
      /** Form input value setter for <input>/<textarea> elements (the native
       * value setter + input event — execCommand does not update React state
       * on plain inputs). */
      setInputValue: (selector: string, value: string) => {
        const el = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null
        if (!el) return false
        const proto = el instanceof HTMLTextAreaElement
          ? window.HTMLTextAreaElement.prototype
          : window.HTMLInputElement.prototype
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        setter?.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      },
      blurActive: () => {
        ;(document.activeElement as HTMLElement | null)?.blur()
        return true
      },
    }
    ;(window as unknown as Record<string, unknown>).__poo261 = api
    setReady(true)
  }, [store, theme, sessionId])

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">
      <div className="min-h-0 flex-1" data-testid="poo261-shell">
        <ChatPage sessionId={sessionId} />
      </div>
      <span data-testid="poo261-ready" style={{ display: 'none' }}>{String(ready)}</span>
      <span data-testid="poo261-active-session" style={{ display: 'none' }}>{sessionId}</span>
    </div>
  )
}

function Root() {
  return (
    <JotaiProvider store={harnessStore}>
      <ThemeProvider defaultMode={initialTheme} activeWorkspaceId={WORKSPACE_ID}>
        <TooltipProvider>
          <EscapeInterruptProvider>
            {/* The production App mounts ActionRegistryProvider ABOVE
            FocusProvider; pages read useActionRegistry — without it the host
            crashes before any scenario can drive a surface. */}
            <ActionRegistryProvider>
              <FocusProvider>
                <DismissibleLayerProvider>
                  <ModalProvider>
                    <NavigationProvider
                      workspaceId={WORKSPACE_ID}
                      workspaceSlug={null}
                      onCreateSession={async () => sessionsById[SESSION_FACTS]}
                      onInputChange={() => {}}
                      getDraft={() => ''}
                    >
                      <ProductSpaceProvider value={spaceContext}>
                        <ShellHost>
                          <HarnessBridge />
                        </ShellHost>
                      </ProductSpaceProvider>
                    </NavigationProvider>
                  </ModalProvider>
                </DismissibleLayerProvider>
              </FocusProvider>
            </ActionRegistryProvider>
            <Toaster position="bottom-right" visibleToasts={4} />
          </EscapeInterruptProvider>
        </TooltipProvider>
      </ThemeProvider>
    </JotaiProvider>
  )
}

const reactRoot: Root = createRoot(document.getElementById('root')!)
reactRoot.render(<Root />)
