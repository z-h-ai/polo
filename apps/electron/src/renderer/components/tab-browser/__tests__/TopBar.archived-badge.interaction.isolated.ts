/** POO-586 — the「已归档」tab badge is the always-reachable restore entry:
 * the badge (on every surface the tab strip renders) opens a small popover —
 * managers/owners get the 「取消归档」 ACTION (an INTENT on the projects
 * bus; HomePage, the directory owner, executes the write), a plain member
 * gets only the honest 「恢复需联系管理员」 note. The badge click fences the
 * tab behavior: activating the tab and dragging it both stay fenced behind
 * stopPropagation, and focus returns to the badge after the action.
 *
 * Harness pattern follows TabShell.project-topbar.interaction.isolated.ts:
 * the real TabShell + TabShellProvider mount (TabContent stubbed), a real
 * ProductSpaceProvider so the badge's publish reads a live scope, and the
 * controllable matchMedia fixture. Real Radix popover — the content mounts
 * asynchronously on open.
 */
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import { activeTabIdAtom, openTabsAtom } from '@/atoms/tab-browser'
import {
  publishProjectUnarchiveRequested,
  subscribeProjectArchiveIntent,
  type ProjectArchiveIntentEvent,
} from '@/components/projects/projects-bus'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'
import { POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'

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
// under test here — only the bar and its badge popover.
mock.module('../TabContent', () => ({
  TabContent: ({ renderPolo }: { renderPolo: () => ReactNode }) =>
    createElement('div', { 'data-testid': 'tab-content-stub', children: renderPolo() }),
}))

const { TabShell } = await import('../TabShell')
const { TabShellProvider } = await import('@/context/TabShellContext')
const { AppShellProvider } = await import('@/context/AppShellContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, act, fireEvent, waitFor } = await import('@testing-library/react')

const ACCOUNT_ID = 'account-badge'
const SPACE_ID = 'space-badge'
const ENTERPRISE_ID = 'ent-badge'

let viewportWidth = 1280

function matchesMediaQuery(query: string, width: number): boolean {
  const minMatch = query.match(/min-width:\s*(\d+)px/)
  if (minMatch && width < Number(minMatch[1])) return false
  const maxMatch = query.match(/max-width:\s*(\d+)px/)
  if (maxMatch && width > Number(maxMatch[1])) return false
  return Boolean(minMatch || maxMatch)
}

function installMatchMedia(): void {
  window.matchMedia = ((query: string) => ({
    get matches() {
      return matchesMediaQuery(query, viewportWidth)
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

function archivedProjectTab(myRole: 'owner' | 'manager' | 'member'): TabInstance {
  return {
    id: 'project-archived',
    appId: 'project-archived',
    type: 'project',
    title: '已归档项目页签',
    project: {
      projectId: 'pj-archived-tab',
      name: '已归档项目页签',
      organizationEnterpriseId: ENTERPRISE_ID,
      organizationProductSpaceId: SPACE_ID,
      myRole,
      archivedAt: '2026-12-24T00:00:00.000Z',
    },
  }
}

function productSpaceValue() {
  const activeSpace = {
    id: SPACE_ID,
    kind: 'enterprise',
    enterpriseId: ENTERPRISE_ID,
    name: '徽标组织',
    role: 'member',
    accessMode: 'active',
    payer: { kind: 'enterprise', enterpriseId: ENTERPRISE_ID },
  }
  return {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: SPACE_ID,
    activeProductSpace: activeSpace,
    productSpaces: [activeSpace],
    allProductSpaces: [activeSpace],
    personalProductSpaceId: 'space-personal-badge',
    productSpaceContextKey: createProductSpaceContextKey(ACCOUNT_ID, SPACE_ID),
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: () => {},
    onRetryFailedStops: () => {},
    onRetryTargetLoad: () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
}

function Host(myRole: 'owner' | 'manager' | 'member'): ReactNode {
  return createElement(TooltipProvider, {
    delayDuration: 0,
    children: createElement(ProductSpaceProvider, {
      value: productSpaceValue() as never,
      children: createElement(AppShellProvider, {
        value: { currentAdminUser: { username: 'member' } } as never,
        children: createElement(TabShellProvider, {
          workspaceId: 'archived-badge-shell',
          children: createElement(TabShell, {
            renderPolo: () => createElement('div', { 'data-testid': 'polo-surface', children: 'polo' }),
          }),
        }),
      }),
    }),
  })
}

beforeEach(async () => {
  viewportWidth = 1280
  installMatchMedia()
  localStorage.clear()
  getDefaultStore().set(openTabsAtom, [POLO_TAB])
  getDefaultStore().set(activeTabIdAtom, 'home')
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getTabBrowserApps: async () => [],
      onMenuCloseTab: () => () => {},
      onDeepLinkNavigate: () => () => {},
      isDebugMode: async () => false,
      onMenuToggleSidebar: () => () => {},
    },
  })
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

async function mountShellWithTab(myRole: 'owner' | 'manager' | 'member') {
  const tab = archivedProjectTab(myRole)
  const view = render(createElement(I18nextProvider, { i18n, children: Host(myRole) }))
  await screen.findByTestId('app-topbar')
  await act(async () => {
    getDefaultStore().set(openTabsAtom, [POLO_TAB, tab])
    // The PROJECT tab is the ACTIVE one: the badge must work from inside it
    // (the user is inside another project) without activating anything.
    getDefaultStore().set(activeTabIdAtom, tab.id)
  })
  await waitFor(() => expect(screen.getByTestId('topbar-tab-archived-badge')).toBeTruthy())
  return { view, tab }
}

describe('POO-586:「已归档」页签徽标 popover（恢复双入口）', () => {
  it('管理者：徽标可点开 popover 出「取消归档」；点击发意图并关弹层、焦点回徽标、页签不被激活', async () => {
    const intents: ProjectArchiveIntentEvent[] = []
    const unsubscribe = subscribeProjectArchiveIntent(event => intents.push(event))
    try {
      const { tab } = await mountShellWithTab('manager')
      const badge = screen.getByTestId('topbar-tab-archived-badge')
      badge.focus()

      // The badge click fences the tab: no activation, popover opens.
      fireEvent.click(badge)
      const unarchiveButton = await screen.findByTestId('topbar-archived-unarchive')
      expect(unarchiveButton.textContent).toBe('取消归档')
      expect(getDefaultStore().get(activeTabIdAtom)).toBe(tab.id)

      // The action publishes the intent (account + projectId) and closes the
      // popover; focus returns to the badge.
      fireEvent.click(unarchiveButton)
      await waitFor(() => expect(intents).toEqual([
        { type: 'unarchive-requested', accountId: ACCOUNT_ID, projectId: 'pj-archived-tab' },
      ]))
      await waitFor(() => expect(screen.queryByTestId('topbar-archived-unarchive')).toBeNull())
      expect(document.activeElement).toBe(badge)
      expect(getDefaultStore().get(activeTabIdAtom)).toBe(tab.id)
      void tab
    } finally {
      unsubscribe()
    }
  })

  it('所有者同管理者；直接总线上的一家意图（对照投递形状）不受本挂载影响', async () => {
    const intents: ProjectArchiveIntentEvent[] = []
    const unsubscribe = subscribeProjectArchiveIntent(event => intents.push(event))
    try {
      await mountShellWithTab('owner')
      fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
      await screen.findByTestId('topbar-archived-unarchive')
      // The owner branch renders the SAME action (role gate: owner|manager).
      expect(screen.getByTestId('topbar-archived-unarchive').textContent).toBe('取消归档')

      // The bus contract itself: a programmatic publish still delivers.
      act(() => { publishProjectUnarchiveRequested(ACCOUNT_ID, 'pj-elsewhere') })
      expect(intents.some(event => event.projectId === 'pj-elsewhere')).toBe(true)
    } finally {
      unsubscribe()
    }
  })

  it('普通成员：popover 只出「恢复需联系管理员」说明，无取消归档动作', async () => {
    await mountShellWithTab('member')
    fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
    const hint = await screen.findByTestId('topbar-archived-member-hint')
    expect(hint.textContent).toBe('恢复需联系管理员')
    expect(screen.queryByTestId('topbar-archived-unarchive')).toBeNull()
  })

  it('徽标拖拽被围住：拖拽起点在徽标上时页签 dataTransfer 不被写入', async () => {
    await mountShellWithTab('manager')
    const badge = screen.getByTestId('topbar-tab-archived-badge')
    // The tab container's React onDragStart writes `text/plain = tab.id` —
    // the badge's synthetic stopPropagation must fence it, so the drag never
    // becomes a tab reorder drag.
    const setData = jest.fn()
    const dragEvent = new Event('dragstart', { bubbles: true })
    Object.defineProperty(dragEvent, 'dataTransfer', { value: { setData } })
    badge.dispatchEvent(dragEvent)
    expect(setData).not.toHaveBeenCalled()
  })
})
