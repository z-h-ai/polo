import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { Component, createElement, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'

GlobalRegistrator.register()
setupI18n()
await i18n.changeLanguage('en')

// electronAPI must exist BEFORE the renderer module graph loads (some modules
// read it at module scope). Shape-faithful for the slice the appearance page
// touches; `getToolIconConfigPath` resolves so the tool-icons section mounts
// EditPopover (POO-551: the path comes from the backend channel, not
// getHomeDir — the page no longer asks for the home dir).
const electronApiCalls: string[] = []
;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = new Proxy({
  getRuntimeEnvironment: () => 'electron',
  loadPresetThemes: async () => [],
  getAllWorkspaceThemes: async () => ({}) as Record<string, string | undefined>,
  getToolIconMappings: async () => [],
  getToolIconConfigPath: async () => '/tmp/polo-test-config/tool-icons/tool-icons.json',
  getHomeDir: async () => '/Users/tester',
  readWorkspaceImage: async () => null,
} as Record<string, unknown>, {
  get(target, prop) {
    if (typeof prop === 'string') electronApiCalls.push(prop)
    return target[prop as string]
  },
})

// Vite-only `?url` import reached through EditPopover's Markdown dependency.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))

// ThemeContext reads theme JSON through import.meta.glob (Vite-only); stand in
// with the minimal hook shape the appearance page consumes.
const themeState = {
  mode: 'system', setMode: () => {},
  colorTheme: 'default', setColorTheme: () => {},
  font: 'system', setFont: () => {},
  activeWorkspaceId: 'ws-1', setWorkspaceColorTheme: () => {},
  themeLoadError: null, themeResolvedFrom: 'none',
}
mock.module('@/context/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children?: ReactNode }) => children ?? null,
  useTheme: () => themeState,
  useOptionalTheme: () => themeState,
}))

// The Radix scroll area needs layout APIs happy-dom lacks; the surface scrolls
// identically through a plain div for this test.
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

// @polo-ai/ui loads for real: EditPopover's dependency chain (ChatDisplay,
// Markdown, …) needs the full export surface. The context providers it
// contributes (Platform/Tooltip) are mounted below like production does.

const { cleanup, render, waitFor } = await import('@testing-library/react')
const { PlatformProvider, TooltipProvider } = await import('@polo-ai/ui')
const { AppShellProvider } = await import('@/context/AppShellContext')
type AppShellContextType = import('@/context/AppShellContext').AppShellContextType
const { TabShellContext } = await import('@/context/TabShellContext')
const { getDefaultStore } = await import('jotai')
const { settingsTabSubpageAtom } = await import('@/atoms/tab-browser')
const { SettingsTabContent } = await import('../SettingsTabContent')

/** Records what the root Sentry boundary would have caught in production. */
class RecordingBoundary extends Component<{ children: ReactNode }, { crashed: boolean }> {
  state = { crashed: false }
  static getDerivedStateFromError() { return { crashed: true } }
  componentDidCatch(error: Error) { caught.push(error) }
  render() { return this.state.crashed ? createElement('p', null, 'crash-fallback') : this.props.children }
}
const caught: Error[] = []

const shellValue = {
  workspaces: [{ id: 'ws-1', name: 'Demo', rootPath: '/tmp/demo' }],
  activeWorkspaceId: 'ws-1',
  pendingPermissions: new Map(),
  pendingCredentials: new Map(),
  pendingQuestions: new Map(),
  sessionOptions: {},
  onCreateSession: async () => 'session-1',
  onCreateEditPopoverSession: async () => 'session-1',
  onSendMessage: async () => {},
  onRespondToPermission: () => {},
  onRespondToCredential: () => {},
  onRespondToQuestion: () => {},
  onGetEditPopoverPendingQuestion: async () => null,
} as unknown as AppShellContextType

function renderSurface() {
  // POO-392: the surface is the singleton settings tab's body now — the
  // category rides settingsTabSubpageAtom instead of props, and the assistant
  // hand-off reads TabShellContext (mocked minimal: only openApp is consumed
  // here). NO jotai <Provider>: the tree reads the DEFAULT store, which is
  // what the atom is preset on below.
  getDefaultStore().set(settingsTabSubpageAtom, 'appearance')
  const surface = createElement(SettingsTabContent) as ReactElement
  // Same App.tsx layer order the tab body mounts under in production:
  // Platform → Tooltip → AppShell. Deliberately NO EscapeInterruptProvider
  // here — the provider under test is the one SettingsTabContent mounts
  // itself (that is the POO-258 contract).
  return render(
    createElement(RecordingBoundary, {
      children: createElement(I18nextProvider, {
        i18n,
        children: createElement(PlatformProvider, {
          actions: { onOpenFile: async () => {}, onOpenUrl: async () => {} } as never,
          children: createElement(TooltipProvider, {
            delayDuration: 0,
            children: createElement(AppShellProvider, {
              value: shellValue,
              children: createElement(TabShellContext.Provider, {
                value: { openApp: () => {} } as never,
                children: surface,
              }),
            }),
          }),
        }),
      }),
    }),
  )
}

afterEach(() => {
  cleanup()
  caught.length = 0
  electronApiCalls.length = 0
  getDefaultStore().set(settingsTabSubpageAtom, 'app')
})

/**
 * POO-258 (kept for the POO-392 settings tab): the settings tab body mounts
 * its OWN EscapeInterruptProvider — the TabContent subtree does not inherit
 * AppShell's. The appearance page's tool-icons section mounts a real
 * EditPopover once the tool-icons.json path resolves (POO-551: via the
 * `getToolIconConfigPath` channel), and EditPopover calls
 * useEscapeInterrupt() during render. Without the self-provided provider that
 * throws straight to the root Sentry boundary — "出了点问题 / 请重启应用" on
 * every open of 外观.
 */
describe('SettingsTabContent appearance page (POO-258)', () => {
  it('keeps rendering after the tool-icons EditPopover mounts', async () => {
    renderSurface()

    // Page renders first (tool-icons path still loading)…
    await waitFor(() => {
      expect(document.body.textContent).toContain('Tool Icons')
    })

    // …then getToolIconConfigPath resolves and the EditPopover trigger mounts.
    // This is where the unguarded useEscapeInterrupt() threw to the root
    // boundary.
    await waitFor(() => {
      expect(electronApiCalls).toContain('getToolIconConfigPath')
    })
    await waitFor(() => {
      const buttons = Array.from(document.querySelectorAll('button'))
      expect(buttons.some((b) => b.textContent === i18n.t('common.edit'))).toBe(true)
    })

    expect(caught.map((e) => e.message)).toEqual([])
    expect(document.body.textContent).toContain('Tool Icons')
    expect(document.body.textContent).not.toContain('crash-fallback')
  })
})
