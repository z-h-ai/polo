/** POO-221 D9: pure focus mode at the TabShell layer. When the workbench focus
 * atom is active on a DESKTOP (≥768) viewport the shell must NOT mount the
 * TopBar — it renders the 32px `titlebar-drag-region` strip instead (native
 * traffic lights stay draggable) and marks its root with `data-workbench-focus`
 * so CSS `--content-top-offset` drops to 32px. Compact (<768) keeps its own
 * TopBar layout even in focus mode. FX3 (P2-11): the strip is workbench-only —
 * a webapp tab (or any non polo/project surface) keeps its TopBar, since the
 * strip would hide the page chrome for nothing. The real TopBar and TabShell
 * are mounted (mock set follows TabShell.global-settings.interaction.isolated.ts);
 * the viewport fixture mirrors TabShell.scope-isolation.isolated.ts's
 * controllable matchMedia, since the plain bun runner has no real layout engine.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, openTabsAtom } from '@/atoms/tab-browser'
import { workbenchFocusModeAtom } from '@/atoms/workbench-view'
import { HOME_TAB_ID, POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'

/** FX3 (P2-11): a plain webapp tab — focus mode must NOT strip its TopBar. */
const webAppTab: TabInstance = {
  id: 'webapp-focus',
  appId: 'organization:org-1:app-9',
  type: 'webapp',
  title: 'Web App',
  isLoading: false,
}

GlobalRegistrator.register()
setupI18n()
// The home branch (TabContent → ClientHomeRouter) lazily pulls the pdf worker;
// the plain bun runner has no Vite asset pipeline for its `?url` import.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))
// Keep the interaction test on TabShell wiring: the details column is stubbed
// (the real pages are covered by their own suites).
mock.module('@/pages/settings/settings-pages', () => ({
  getSettingsPageComponent: () => {
    const Stub = () => createElement('div', { 'data-testid': 'settings-page-stub' })
    return Stub
  },
}))
// Tab content (home branch pulls MemberCatalog + the whole home tree) is not
// under test here — only the shell's bar/strip decision.
mock.module('../TabContent', () => ({
  TabContent: ({ renderPolo }: { renderPolo: () => ReactNode }) =>
    createElement('div', { 'data-testid': 'tab-content-stub', children: renderPolo() }),
}))

const { TabShell } = await import('../TabShell')
const { TabShellProvider } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, act } = await import('@testing-library/react')

// Controllable desktop-viewport fixture: `matches` is read live through the
// getter, so each test flips the flag BEFORE mounting (the useSyncExternalStore
// snapshot has no change event to replay).
let desktopViewportActive = true

function installMatchMedia(): void {
  window.matchMedia = ((query: string) => ({
    get matches() {
      return desktopViewportActive && query.includes('min-width: 768')
    },
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

function Host() {
  return createElement(TooltipProvider, {
    delayDuration: 0,
    children: createElement(AppShellProvider, {
      value: { currentAdminUser: { username: 'member' } } as never,
      children: createElement(TabShellProvider, {
        workspaceId: 'workbench-focus-strip',
        children: createElement(TabShell, {
          renderPolo: () => createElement('div', { 'data-testid': 'polo-surface', children: 'polo' }),
        }),
      }),
    }),
  })
}

beforeEach(async () => {
  desktopViewportActive = true
  installMatchMedia()
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, HOME_TAB_ID)
  getDefaultStore().set(workbenchFocusModeAtom, null)
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
      onDeepLinkNavigate: () => () => {},
      isDebugMode: async () => false,
      onMenuToggleSidebar: () => () => {},
      onMenuToggleFocusMode: () => () => {},
    },
  })
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

async function mountShell() {
  const view = render(createElement(I18nextProvider, { i18n, children: createElement(Host) }))
  await screen.findByTestId('app-topbar')
  return view
}

async function setFocusMode(value: boolean | null) {
  await act(async () => {
    getDefaultStore().set(workbenchFocusModeAtom, value)
  })
}

describe('POO-221 D9: pure focus mode swaps the TopBar for a drag strip', () => {
  it('desktop focus ON a POLO surface: no TopBar, root carries data-workbench-focus, 32px drag strip renders', async () => {
    const { container } = await mountShell()
    // Hydration resets the active tab to Home (TabShellContext.hydrate), so
    // the surface is activated AFTER mount. FX3 (P2-11): the strip is
    // workbench-only, so this contract holds with the POLO tab active —
    // home/webapp surfaces keep the bar (see the cases below).
    await act(async () => {
      getDefaultStore().set(activeTabIdAtom, POLO_TAB.id)
    })
    await setFocusMode(true)

    expect(screen.queryByTestId('app-topbar')).toBeNull()

    const dragbar = screen.getByTestId('workbench-focus-dragbar')
    expect(dragbar.className).toContain('titlebar-drag-region')

    // The strip lives directly under the shell root, and the root carries the
    // focus marker that flips `--content-top-offset` to 32px in CSS.
    const root = dragbar.closest('[data-workbench-focus="true"]')
    expect(root).toBeTruthy()
    expect((root as HTMLElement).className).toContain('client-material-canvas')
  })

  it('focus OFF and null: the TopBar stays mounted, no strip, no focus marker', async () => {
    const { container } = await mountShell()
    // Default (AppShell not yet mounted → atom null) keeps the bar.
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()

    await setFocusMode(false)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()

    await setFocusMode(null)
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()
  })

  it('compact (<768): focus ON still mounts the TopBar — the strip is desktop-only', async () => {
    desktopViewportActive = false
    const { container } = await mountShell()
    await setFocusMode(true)

    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()
  })

  it('FX3 (P2-11): desktop focus ON with a WEBAPP tab active keeps the TopBar and renders no strip', async () => {
    const { container } = await mountShell()
    // Post-hydration (hydrate() resets to Home and its default openTabs, so
    // the webapp tab must ride in after mount) — this makes the assertion
    // genuinely about the WEBAPP surface, not the home fallback.
    await act(async () => {
      getDefaultStore().set(openTabsAtom, [POLO_TAB, webAppTab])
      getDefaultStore().set(activeTabIdAtom, webAppTab.id)
    })
    await setFocusMode(true)

    // The web page keeps its own chrome — the shell must not strip the bar.
    expect(screen.getByTestId('app-topbar')).toBeTruthy()
    expect(screen.queryByTestId('workbench-focus-dragbar')).toBeNull()
    expect(container.querySelector('[data-workbench-focus]')).toBeNull()
  })
})
