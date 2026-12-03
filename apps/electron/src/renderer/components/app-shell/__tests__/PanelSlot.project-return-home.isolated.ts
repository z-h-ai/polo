/** POO-249 PROJ-UI-05: the frameless desktop project tab's top-right × is a
 * RETURN-HOME affordance, not a panel close:
 *
 * - single panel + active project tab → clicking × calls
 *   `activateHome()` and NEVER `closePanel` — the project tab stays in
 *   `openTabs` (the strip keeps it; closeTab is not called either);
 * - Polo tab active → the × keeps its plain close behavior (closePanel);
 * - multi-panel split (isOnly=false) → plain closePanel;
 * - no TabShellProvider at all → plain closePanel (the optional shell hook
 *   degrades to null without throwing);
 * - the button relabels to `projectTab.returnHome` and carries
 *   `data-testid="project-return-home-button"` ONLY in the project
 *   single-panel shape.
 *
 * MainContentPanel is stubbed (its page graph is not under test); the real
 * AppShellProvider + TabShellContext.Provider wrap the slot, the panel-stack
 * atoms run against jotai's default store so `closePanel` is observable
 * through `panelStackAtom`.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { panelStackAtom, type PanelStackEntry } from '@/atoms/panel-stack'
import { POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'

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

// PanelHeaderCenterButton's @polo-ai/ui barrel transitively imports pdfjs
// (Vite's ?url pipeline) and Sentry — stub both at the module edge like the
// composer harnesses do. Module-load only: no assertion below is affected.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))

// The page graph inside the panel is not under test — the slot's close
// behavior is. The stub mirrors the ONE thing the slot's context override
// feeds into a real page: PanelHeader renders the context's
// rightSidebarButton (where PanelSlot injects the ×).
const { useAppShellContext: readPanelContext } = await import('@/context/AppShellContext')
mock.module('@/components/app-shell/MainContentPanel', () => ({
  MainContentPanel: () => {
    const { leadingAction, rightSidebarButton } = readPanelContext() as {
      leadingAction?: ReactNode
      rightSidebarButton?: ReactNode
    }
    return createElement('div', { 'data-testid': 'main-content-panel-stub' },
      createElement('div', { 'data-testid': 'panel-header-leading-stub' }, leadingAction ?? null),
      createElement('div', { 'data-testid': 'panel-header-actions-stub' }, rightSidebarButton ?? null),
    )
  },
}))

const { AppShellProvider } = await import('@/context/AppShellContext')
const tabShellModule = await import('@/context/TabShellContext')
const { TabShellContext } = tabShellModule
type TabShellContextValue = import('@/context/TabShellContext').TabShellContextValue
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, fireEvent } = await import('@testing-library/react')
const { PanelSlot } = await import('../PanelSlot')

const jotaiStore = getDefaultStore()

const ENTRY: PanelStackEntry = {
  id: 'panel-return-home',
  route: 'allSessions/session/session-return-home',
  proportion: 1,
  panelType: 'session',
  laneId: 'main',
}

const PROJECT_TAB: TabInstance = {
  id: 'project-return-home-tab',
  appId: 'project-return-home-tab',
  type: 'project',
  title: '华东区资料库',
  project: {
    projectId: 'pj-return-home',
    name: '华东区资料库',
    organizationEnterpriseId: 'ent-1',
    organizationProductSpaceId: 'space-1',
    myRole: 'member',
  },
}

/** Mutable shell doubles — each test pins the active tab and records the
 * activateHome / closeTab calls. */
let activateHomeCalls = 0
let closeTabCalls: string[] = []
let shellValue: TabShellContextValue | null = null

function makeShell(activeTab: TabInstance | null): TabShellContextValue {
  return {
    installedApps: [],
    openTabs: activeTab ? [POLO_TAB, activeTab] : [POLO_TAB],
    activeTab: activeTab ?? POLO_TAB,
    activeTabId: activeTab?.id ?? POLO_TAB.id,
    isReady: true,
    activeWebAppNavigation: null,
    webAppPartition: null,
    activateHome: () => { activateHomeCalls += 1 },
    activateTab: () => {},
    openApp: () => {},
    installApp: async () => {},
    closeTab: (tabId: string) => { closeTabCalls.push(tabId) },
    reorderTabs: () => {},
    removeApp: async () => {},
    updateTabInfo: () => {},
    registerWebAppNavigation: () => {},
  }
}

function tree(entry: PanelStackEntry, isOnly: boolean, isCompact = false) {
  return createElement(I18nextProvider, { i18n },
    createElement(TabShellContext.Provider, { value: shellValue },
      createElement(TooltipProvider, {
        delayDuration: 0,
        children: createElement(AppShellProvider, {
          value: { currentAdminUser: { username: 'member' } } as never,
          children: createElement(PanelSlot, {
            entry,
            isOnly,
            isFocusedPanel: true,
            isSidebarAndNavigatorHidden: false,
            isAtLeftEdge: true,
            isAtRightEdge: true,
            proportion: entry.proportion,
            isCompact,
          }),
        } as never),
      }),
    ),
  )
}

beforeEach(async () => {
  activateHomeCalls = 0
  closeTabCalls = []
  shellValue = makeShell(POLO_TAB)
  jotaiStore.set(panelStackAtom, [ENTRY])
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

function closeButton() {
  const node = screen.queryByTestId('project-return-home-button')
    ?? document.querySelector('[aria-label="' + String(i18n.t('common.close')) + '"]')
  return node as HTMLElement | null
}

describe('PanelSlot × 返回首页 (POO-249 PROJ-UI-05)', () => {
  it('项目单面板：× 调 activateHome，不 closePanel —— 项目 tab 留在 openTabs，closeTab 也不触发', () => {
    shellValue = makeShell(PROJECT_TAB)
    render(tree(ENTRY, true))

    const button = screen.getByTestId('project-return-home-button')
    expect(button.getAttribute('aria-label')).toBe(String(i18n.t('projectTab.returnHome')))

    fireEvent.click(button)
    expect(activateHomeCalls).toBe(1)
    // The panel stays in the stack…
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY.id)).toBe(true)
    // …the project tab stays in the shell's strip (activateHome only moves
    // activeTabId), and no tab was closed.
    expect(shellValue!.openTabs.some(tab => tab.id === PROJECT_TAB.id)).toBe(true)
    expect(closeTabCalls).toEqual([])
  })

  it('Polo tab 单面板：× 仍是普通关闭（closePanel），不触发 activateHome', () => {
    shellValue = makeShell(POLO_TAB)
    render(tree(ENTRY, true))

    expect(screen.queryByTestId('project-return-home-button')).toBeNull()
    fireEvent.click(closeButton()!)
    expect(activateHomeCalls).toBe(0)
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY.id)).toBe(false)
  })

  it('多面板分栏（isOnly=false）：项目 tab 下仍是普通 closePanel', () => {
    shellValue = makeShell(PROJECT_TAB)
    render(tree(ENTRY, false))

    expect(screen.queryByTestId('project-return-home-button')).toBeNull()
    fireEvent.click(closeButton()!)
    expect(activateHomeCalls).toBe(0)
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY.id)).toBe(false)
  })

  it('无 TabShellProvider（value=null）：可选中 × 退化为普通 closePanel，不抛错', () => {
    shellValue = null
    render(tree(ENTRY, true))

    expect(screen.queryByTestId('project-return-home-button')).toBeNull()
    fireEvent.click(closeButton()!)
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY.id)).toBe(false)
  })

  it('compact 项目单面板 (M3-A)：× 调 activateHome，而 < 返回列表调 closePanel（永不调 activateHome）', () => {
    shellValue = makeShell(PROJECT_TAB)
    render(tree(ENTRY, true, true))

    // × calls activateHome and keeps the panel in the stack.
    const returnHomeBtn = screen.getByTestId('project-return-home-button')
    fireEvent.click(returnHomeBtn)
    expect(activateHomeCalls).toBe(1)
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY.id)).toBe(true)

    // < (backToList) calls closePanel and NEVER calls activateHome.
    const backBtn = document.querySelector('[aria-label="' + String(i18n.t('common.backToList')) + '"]') as HTMLElement | null
    expect(backBtn).toBeTruthy()
    fireEvent.click(backBtn!)
    expect(activateHomeCalls).toBe(1)
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY.id)).toBe(false)
  })
})
