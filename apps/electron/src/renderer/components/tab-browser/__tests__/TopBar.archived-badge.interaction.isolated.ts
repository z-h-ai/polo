/** POO-586 — the「已归档」tab badge is the always-reachable restore entry:
 * the badge (on every surface the tab strip renders) opens a small popover —
 * managers/owners get the 「取消归档」 ACTION which the BAR executes itself
 * (review P0-1: the bar is the resident surface — HomePage only mounts on
 * the home tab, so the former bus intent sat unheard on every other tab; the
 * write now goes straight through the archive seam under the bar's live
 * scope, the badge flips through the single-row reconcile, and failures
 * speak the shared 403-aware copy), a plain member gets only the honest
 * 「恢复需联系管理员」 note. The badge click fences the tab activation; the
 * POPOVER CONTENT fences it too (review P0-2: a Portal mounts under
 * document.body, but React synthetic clicks still bubble along the component
 * tree to the tab's onClick) — asserted from the NOT-ACTIVE tab, where a
 * bubble would flip activeTabIdAtom; and a drag starting on the badge is the
 * tab's OWN drag (review S2: the dragstart fires on the draggable tab div,
 * never on the badge button — no fence, the tab's existing semantics).
 *
 * Harness pattern follows TabShell.project-topbar.interaction.isolated.ts:
 * the real TabShell + TabShellProvider mount (TabContent stubbed), a real
 * ProductSpaceProvider so the executor reads a live scope, and the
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
import { TAB_REACTIVATED_EVENT } from '@/lib/navigate'
import { encodeRpcErrorCodeInMessage } from '../../../../shared/rpc-error-bridge'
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
// The failure toast is observed through the same sonner slot the app uses.
const toastErrorSpy = jest.fn()
mock.module('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorSpy(...args),
    success: jest.fn(),
  },
}))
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

const pmRestoreProjectSpy = jest.fn(async (..._args: unknown[]): Promise<unknown> => ({}))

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

function archivedProjectTab(myRole: 'owner' | 'manager' | 'member', overrides: Record<string, unknown> = {}): TabInstance {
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
      ...overrides,
    },
  }
}

function productSpaceValue(overrides: { pendingSwitch?: unknown } = {}) {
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
    pendingSwitch: overrides.pendingSwitch ?? null,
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

function Host(myRole: 'owner' | 'manager' | 'member', spaceOverrides: { pendingSwitch?: unknown } = {}): ReactNode {
  return createElement(TooltipProvider, {
    delayDuration: 0,
    children: createElement(ProductSpaceProvider, {
      value: productSpaceValue(spaceOverrides) as never,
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
  toastErrorSpy.mockClear()
  pmRestoreProjectSpy.mockReset()
  pmRestoreProjectSpy.mockImplementation(async () => ({}))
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
      pmRestoreProject: (...args: unknown[]) => pmRestoreProjectSpy(...(args as [])),
    },
  })
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

/** Mounts the shell with ONE archived project tab in the strip. `activate`
 * picks the P0-2 branch: the review's hard case is the NOT-active tab, where
 * a bubble from the popover would silently flip the active tab. */
async function mountShellWithTab(myRole: 'owner' | 'manager' | 'member', options?: { activate?: boolean; projectOverrides?: Record<string, unknown>; pendingSwitch?: unknown }) {
  const tab = archivedProjectTab(myRole, options?.projectOverrides)
  const view = render(createElement(I18nextProvider, { i18n, children: Host(myRole, { pendingSwitch: options?.pendingSwitch }) }))
  await screen.findByTestId('app-topbar')
  await act(async () => {
    getDefaultStore().set(openTabsAtom, [POLO_TAB, tab])
    if (options?.activate) {
      getDefaultStore().set(activeTabIdAtom, tab.id)
    }
  })
  await waitFor(() => expect(screen.getByTestId('topbar-tab-archived-badge')).toBeTruthy())
  return { view, tab }
}

describe('POO-586:「已归档」页签徽标 popover（恢复双入口，bar 直接执行）', () => {
  it('管理者、页签未激活：点「取消归档」直接写恢复（scope 信封＋projectId）、无页签切换、无 reactivated 事件、成功后徽标消失', async () => {
    const reactivated = jest.fn()
    window.addEventListener(TAB_REACTIVATED_EVENT, reactivated)
    try {
      // The PROJECT tab is INACTIVE (home is active): the P0-1 scenario — the
      // user is on another surface and the badge must still write.
      const { tab } = await mountShellWithTab('manager')
      const badge = screen.getByTestId('topbar-tab-archived-badge')
      badge.focus()

      // The badge click fences the tab: no activation, popover opens.
      fireEvent.click(badge)
      const unarchiveButton = await screen.findByTestId('topbar-archived-unarchive')
      expect(unarchiveButton.textContent).toBe('取消归档')
      expect(getDefaultStore().get(activeTabIdAtom)).toBe('home')

      // The action writes through the seam under the LIVE scope (the real
      // lib merges the projectId into the envelope — the mocked suites keep
      // it a second argument; this file exercises the real lib over the
      // mocked bridge).
      fireEvent.click(unarchiveButton)
      await waitFor(() => expect(pmRestoreProjectSpy).toHaveBeenCalledTimes(1))
      expect(pmRestoreProjectSpy.mock.calls[0]?.[0]).toEqual({
        accountId: ACCOUNT_ID,
        productSpaceId: SPACE_ID,
        organizationEnterpriseId: ENTERPRISE_ID,
        projectId: 'pj-archived-tab',
      })
      expect(pmRestoreProjectSpy.mock.calls[0]?.[1]).toBeUndefined()
      // No tab switch, no reactivation — the popover click must never become
      // a tab click (review P0-2).
      expect(getDefaultStore().get(activeTabIdAtom)).toBe('home')
      expect(reactivated).not.toHaveBeenCalled()
      await waitFor(() => expect(screen.queryByTestId('topbar-archived-unarchive')).toBeNull())
      // (The action's focus-return-to-badge contract is asserted on the
      // FAILURE branch below — on SUCCESS the badge itself unmounts the
      // moment the reconcile flips the stamp, so the success branch re-homes
      // focus on the stable home tab button instead of document.body.)
      await waitFor(() => expect(screen.queryByTestId('topbar-tab-archived-badge')).toBeNull())
      const carried = getDefaultStore().get(openTabsAtom).find(candidate => candidate.id === tab.id)
      expect(carried?.project?.archivedAt).toBeNull()
      expect(getDefaultStore().get(activeTabIdAtom)).toBe('home')
      expect(reactivated).not.toHaveBeenCalled()
      // review fix 2 (小项4): success focus lands on the home tab button — a
      // reachable strip control, never document.body.
      expect(document.activeElement).toBe(screen.getByTestId('topbar-home-tab'))
    } finally {
      window.removeEventListener(TAB_REACTIVATED_EVENT, reactivated)
    }
  })

  it('页签已激活时动作不回归：写入照旧、不发 reactivated（P0-2 的已激活对照）', async () => {
    const reactivated = jest.fn()
    window.addEventListener(TAB_REACTIVATED_EVENT, reactivated)
    try {
      await mountShellWithTab('owner', { activate: true })
      fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
      const unarchiveButton = await screen.findByTestId('topbar-archived-unarchive')
      expect(screen.getByTestId('topbar-archived-unarchive').textContent).toBe('取消归档')
      fireEvent.click(unarchiveButton)
      await waitFor(() => expect(pmRestoreProjectSpy).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(screen.queryByTestId('topbar-tab-archived-badge')).toBeNull())
      expect(reactivated).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(TAB_REACTIVATED_EVENT, reactivated)
    }
  })

  it('review P0-2：点弹层内容区（非按钮）不沿 React 树冒泡激活页签、无 reactivated 事件', async () => {
    const reactivated = jest.fn()
    window.addEventListener(TAB_REACTIVATED_EVENT, reactivated)
    try {
      // The member branch renders only the <p> hint — clicking the popover
      // content (and the hint inside it) exercises the bubbling fence on an
      // INACTIVE tab, where a bubble would activate it.
      const { tab } = await mountShellWithTab('member')
      expect(getDefaultStore().get(activeTabIdAtom)).toBe('home')
      fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
      const hint = await screen.findByTestId('topbar-archived-member-hint')
      expect(hint.textContent).toBe('恢复需联系管理员')
      expect(screen.queryByTestId('topbar-archived-unarchive')).toBeNull()

      fireEvent.click(hint)
      const content = hint.closest('[data-slot="popover-content"]') as HTMLElement | null
      if (content) fireEvent.click(content)
      expect(getDefaultStore().get(activeTabIdAtom)).toBe('home')
      expect(getDefaultStore().get(openTabsAtom).find(candidate => candidate.id === tab.id)?.id).toBe(tab.id)
      expect(reactivated).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(TAB_REACTIVATED_EVENT, reactivated)
    }
  })

  it('权限类失败（coded prj_forbidden）→「恢复需联系管理员」；普通失败→通用文案；焦点回徽标', async () => {
    const { tab } = await mountShellWithTab('manager')
    fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
    const unarchiveButton = await screen.findByTestId('topbar-archived-unarchive')

    // 403: the coded bridge error survives; the honest member copy surfaces
    // (the SAME helper HomePage speaks — no drift).
    pmRestoreProjectSpy.mockImplementationOnce(async () => {
      throw new Error(encodeRpcErrorCodeInMessage('prj_forbidden', 'forbidden'))
    })
    fireEvent.click(unarchiveButton)
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(1))
    expect(toastErrorSpy.mock.calls[0]?.[0]).toBe('恢复需联系管理员')
    // The failure keeps the badge mounted — focus returned to it (the control
    // the user came from).
    expect(screen.getByTestId('topbar-tab-archived-badge')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByTestId('topbar-tab-archived-badge'))

    // Any other failure keeps the generic copy (HOME5-A-13).
    await waitFor(() => expect(screen.queryByTestId('topbar-archived-unarchive')).toBeNull())
    fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
    const retryButton = await screen.findByTestId('topbar-archived-unarchive')
    pmRestoreProjectSpy.mockImplementationOnce(async () => { throw new Error('transport down') })
    fireEvent.click(retryButton)
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledTimes(2))
    expect(toastErrorSpy.mock.calls[1]?.[0]).toBe('取消归档失败，请稍后重试')
    // The failure leaves the tab exactly as it was (the badge stays).
    expect(screen.getByTestId('topbar-tab-archived-badge')).toBeTruthy()
    void tab
  })

  it('review P0-1 scope 戳防护（执行路径）：异 space 的页签负载不写、不关弹层、不 toast', async () => {
    await mountShellWithTab('manager', { projectOverrides: { organizationProductSpaceId: 'space-OTHER' } })
    fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
    const unarchiveButton = await screen.findByTestId('topbar-archived-unarchive')
    fireEvent.click(unarchiveButton)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(pmRestoreProjectSpy).toHaveBeenCalledTimes(0)
    // The space fence lives on the EXECUTE path only (the display gate is
    // just canManage): the click is swallowed BEFORE the popover closes, so
    // the control stays where the user left it — no write, no toast.
    expect(screen.getByTestId('topbar-archived-unarchive')).toBeTruthy()
    expect(toastErrorSpy).toHaveBeenCalledTimes(0)
  })

  it('review fix 2 小项3：mid-switch scope（pendingSwitch）不提供恢复入口——不写、不关弹层', async () => {
    await mountShellWithTab('manager', { pendingSwitch: { targetSpaceId: 'space-next' } as never })
    fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
    const unarchiveButton = await screen.findByTestId('topbar-archived-unarchive')
    fireEvent.click(unarchiveButton)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    // The same pendingSwitch discipline as the admin console entries: a
    // mid-switch scope offers no entry — the popover stays open, nothing
    // fires.
    expect(pmRestoreProjectSpy).toHaveBeenCalledTimes(0)
    expect(screen.getByTestId('topbar-archived-unarchive')).toBeTruthy()
    expect(toastErrorSpy).toHaveBeenCalledTimes(0)
  })

  it('review fix 2 小项2：busy 期间重开弹层再点不重入——写入仍只一次，释放后成功翻徽标', async () => {
    await mountShellWithTab('manager')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    // The write HANGS: the busy window is observable.
    pmRestoreProjectSpy.mockImplementationOnce(() => gate)
    fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
    const unarchiveButton = await screen.findByTestId('topbar-archived-unarchive')
    fireEvent.click(unarchiveButton)
    await waitFor(() => expect(pmRestoreProjectSpy).toHaveBeenCalledTimes(1))
    // The popover closed on the accepted click; reopen it WHILE the write is
    // still pending and click again — the busy guard must swallow it.
    await waitFor(() => expect(screen.queryByTestId('topbar-archived-unarchive')).toBeNull())
    fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
    const retryButton = await screen.findByTestId('topbar-archived-unarchive')
    fireEvent.click(retryButton)
    await act(async () => { await Promise.resolve() })
    expect(pmRestoreProjectSpy).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('topbar-archived-unarchive')).toBeTruthy()

    // The swallowed click leaves the popover open; the user dismisses it the
    // normal way (another badge click toggles the trigger closed) while the
    // write is still pending.
    fireEvent.click(screen.getByTestId('topbar-tab-archived-badge'))
    await waitFor(() => expect(screen.queryByTestId('topbar-archived-unarchive')).toBeNull())

    // Release the pending write: it succeeds, the badge flips, focus re-homes.
    release()
    await waitFor(() => expect(screen.queryByTestId('topbar-tab-archived-badge')).toBeNull())
    expect(document.activeElement).toBe(screen.getByTestId('topbar-home-tab'))
  })

  it('review S2：徽标上的 dragstart 是页签自己的拖拽（派发在可拖拽页签 div 上，dataTransfer 写入页签 id）', async () => {
    await mountShellWithTab('manager')
    const tabDiv = document.querySelector('[data-tab-id="project-archived"]') as HTMLElement
    expect(tabDiv).toBeTruthy()
    // Real browser behavior: dragstart dispatches on the DRAGGABLE source —
    // the tab container. The badge sits inside it, so a drag that starts on
    // the badge IS a tab drag (the tab's existing reorder semantics; the
    // former badge-side stopPropagation fence was dead code — the event
    // never fired on the button).
    const setData = jest.fn()
    const dragEvent = new Event('dragstart', { bubbles: true })
    Object.defineProperty(dragEvent, 'dataTransfer', { value: { setData } })
    tabDiv.dispatchEvent(dragEvent)
    expect(setData).toHaveBeenCalledWith('text/plain', 'project-archived')
  })
})
