/**
 * TopBar notification bell — the POO-467 panel behavior (replaces the old
 * capped-list「view all sessions」test; the four-group panel has no overflow
 * entry — every group renders in full).
 *
 * Pinned here (shared-process isolated pattern, see TopBar.app-menu.isolated.ts):
 * - the badge: count = 未看新动态＋等你处理, hidden at 0, red accent while
 *   等你处理 (needs) — N4;
 * - the panel groups render in order 等你处理 → 新动态 → 正在进行 → 看过的,
 *   with seen rows dimmed (data-seen) and a needs row carrying the red bar;
 * - 全部已读 appears only while unseen fresh rows exist and marks exactly
 *   them seen;
 * - a fresh row click: deep-links with the event's message id, marks the row
 *   seen, and closes the panel (controlled open — V3-A);
 * - the empty state when there is nothing.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/TopBar.notifications-view-all.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

// Shared-process pattern: register happy-dom only when no window exists and
// pin a macOS userAgent so `isMac`/`isWebUI` stay stable across files.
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

import { POLO_TAB, type TabInstance } from '../../../../shared/tab-browser-types'
import type { NotificationCenterSnapshot } from '@polo-ai/shared/protocol'

// Tests reassign before a fresh render (the bell snapshot; the session meta
// map feeds TopBar's project-tab focus logic AND the 正在进行 merge).
let snapshot: NotificationCenterSnapshot = { needs: [], fresh: [], seen: [], runningCount: 0 }
let processingMetas: Array<{ id: string; name: string; isProcessing: boolean; workspaceId: string; projectId?: string; lastMessageAt?: number }> = []
const sessionMetaMap = (): Map<string, (typeof processingMetas)[number]> => new Map(processingMetas.map(meta => [meta.id, meta]))

const activateTabSpy = mock((_tabId: string) => {})
const markSeenCalls: string[][] = []
const navigateCalls: string[] = []
const cancelCalls: string[] = []

// The open-tab strip is mutable so the project-name resolution tests (M4)
// can mount a project tab; reset per test.
let stubOpenTabs: TabInstance[] = [POLO_TAB]

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => ({ resolvedMode: 'light', setMode: () => {} }) }))
mock.module('@/atoms/sessions', () => ({ sessionMetaMapAtom: {} }))
// POO-586 review fix: the bar holds the jotai store for the badge restore
// (never driven in this suite — a stub keeps the mount honest).
mock.module('jotai', () => ({ useAtomValue: () => sessionMetaMap(), useSetAtom: () => () => {}, atom: () => ({}), useStore: () => ({ get: () => [], set: () => undefined }) }))
mock.module('@/context/AppShellContext', () => ({ useOptionalAppShellContext: () => null }))
mock.module('@/context/ClientPageContext', () => ({ useOptionalClientPage: () => ({ isHeaderLineVisible: false }) }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    activeTab: POLO_TAB,
    activeTabId: POLO_TAB.id,
    openTabs: stubOpenTabs,
    activateHome: () => {},
    activateTab: activateTabSpy,
    closeTab: () => {},
    reorderTabs: () => {},
  }),
}))

// navigate() dispatches a window event; record calls instead. The real routes
// table stays intact so assertions use production route strings.
const navigateMock = mock((route: string) => { navigateCalls.push(route) })
const { routes } = await import('../../../../shared/routes')
mock.module('@/lib/navigate', () => ({ navigate: navigateMock, routes, NAVIGATE_EVENT: 'polo-ai-navigate', TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated' }))

// The avatar menu has its own coverage in TopBar.app-menu.isolated.ts; stub it
// so its electronAPI probes stay out of this file's scope.
mock.module('@/components/app-menu/WorkbenchAccountMenu', () => ({
  WorkbenchAccountMenu: () => createElement('div', { 'data-testid': 'topbar-account-menu' }),
}))

// The bell's own channel fixtures — the aggregate pull + push + seen write.
const bellApi = {
  getNotificationCenter: async () => snapshot,
  onNotificationCenterChanged: (_cb: (snap: NotificationCenterSnapshot) => void) => () => {},
  markNotificationsSeen: async (sessionIds: string[]) => {
    markSeenCalls.push(sessionIds)
    return { marked: sessionIds }
  },
  cancelProcessing: async (sessionId: string, _silent?: boolean) => {
    cancelCalls.push(sessionId)
  },
}

Object.defineProperty(window, 'electronAPI', { configurable: true, value: bellApi })

const { render, screen, cleanup, within } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { ActionRegistryProvider } = await import('@/actions')
const { TopBar } = await import('../TopBar')

const NOW = Date.now()

function baseSnapshot(overrides: Partial<NotificationCenterSnapshot> = {}): NotificationCenterSnapshot {
  return {
    needs: [],
    fresh: [],
    seen: [],
    runningCount: 0,
    ...overrides,
  }
}

function tree() {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(ActionRegistryProvider, null, createElement(TopBar)),
  )
}

async function openBell() {
  const user = userEvent.setup()
  await user.click(screen.getByTestId('topbar-notifications'))
  await waitForPanel()
  return user
}

async function waitForPanel() {
  const { waitFor } = await import('@testing-library/react')
  await waitFor(() => screen.getByTestId('topbar-notifications-panel'))
}

beforeEach(() => {
  snapshot = baseSnapshot()
  processingMetas = []
  markSeenCalls.length = 0
  navigateCalls.length = 0
  cancelCalls.length = 0
  stubOpenTabs = [POLO_TAB]
})

afterEach(() => {
  cleanup()
  activateTabSpy.mockClear()
  navigateMock.mockClear()
})

describe('TopBar notification bell (POO-467)', () => {
  it('badge: count = 新动态＋等你处理, hidden at zero, red accent while waiting on the user', async () => {
    snapshot = baseSnapshot({
      needs: [{ sessionId: 'need-1', workspaceId: 'ws', kind: 'permission', summary: '等你授权', at: NOW - 60_000 }],
      fresh: [{ sessionId: 'done-1', workspaceId: 'ws', kind: 'done', summary: '做完了', messageId: 'm-done-1', at: NOW - 120_000 }],
    })
    const { waitFor } = await import('@testing-library/react')
    render(tree())

    // Visible count = 1 (fresh) + 1 (needs) = 2; the accent is destructive.
    // The aggregate arrives via the async initial pull — settle first.
    await waitFor(() => expect(screen.getByTestId('topbar-notifications-badge').textContent).toBe('2'))
    expect(screen.getByTestId('topbar-notifications-badge').className).toContain('bg-destructive')

    // No needs → the neutral pill.
    snapshot = baseSnapshot({
      fresh: [{ sessionId: 'done-1', workspaceId: 'ws', kind: 'done', summary: '做完了', at: NOW - 120_000 }],
    })
    cleanup()
    render(tree())
    await waitFor(() => expect(screen.getByTestId('topbar-notifications-badge').textContent).toBe('1'))
    expect(screen.getByTestId('topbar-notifications-badge').className).toContain('bg-foreground')

    // Nothing at all → no badge (wait for the pull to settle).
    snapshot = baseSnapshot()
    cleanup()
    render(tree())
    await waitFor(() => expect(screen.queryByTestId('topbar-notifications-badge')).toBeNull())
  })

  it('panel: the four groups render in order — needs, fresh (没跑成在前), running, seen — with the needs bar and dimmed seen rows', async () => {
    snapshot = baseSnapshot({
      needs: [{ sessionId: 'need-1', workspaceId: 'ws', kind: 'question', summary: '有个问题', at: NOW - 60_000 }],
      fresh: [
        { sessionId: 'done-1', workspaceId: 'ws', kind: 'done', summary: '做完了', at: NOW - 120_000 },
        { sessionId: 'fail-1', workspaceId: 'ws', kind: 'failed', summary: '没跑成', messageId: 'm-fail-1', at: NOW - 90_000 },
      ],
      seen: [{ sessionId: 'seen-1', workspaceId: 'ws', kind: 'done', summary: '看过的事件', at: NOW - 9_000_000, seenAt: NOW - 8_000_000 }],
    })
    processingMetas = [{ id: 'run-1', name: '正在跑的对话', isProcessing: true, workspaceId: 'ws' }]
    render(tree())

    const user = await openBell()

    const panel = screen.getByTestId('topbar-notifications-panel')
    const needsGroup = within(panel).getByTestId('topbar-notifications-group-needs')
    const freshGroup = within(panel).getByTestId('topbar-notifications-group-fresh')
    const runningGroup = within(panel).getByTestId('topbar-notifications-group-running')
    const seenGroup = within(panel).getByTestId('topbar-notifications-group-seen')
    // DOM order: needs → fresh → running → seen.
    expect(needsGroup.compareDocumentPosition(freshGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(freshGroup.compareDocumentPosition(runningGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(runningGroup.compareDocumentPosition(seenGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // 没跑成排在做完了前面 (failed first inside the fresh group).
    const freshRows = within(freshGroup).getAllByTestId('topbar-notification-row')
    expect(freshRows[0]!.getAttribute('data-kind')).toBe('failed')

    // The needs row carries the red bar; the seen row is dimmed (data-seen).
    expect(within(needsGroup).getByTestId('topbar-notification-row').getAttribute('data-kind')).toBe('question')
    expect(within(seenGroup).getByTestId('topbar-notification-row').getAttribute('data-seen')).toBe('1')

    // The seen row still opens (W1-A: 看过的还能点).
    await user.click(within(seenGroup).getByTestId('topbar-notification-row'))
    expect(navigateCalls.some(r => r.startsWith('allSessions/session/seen-1'))).toBe(true)
  })

  it('hover actions: fresh/needs rows offer 去 (no ✓ anywhere, W2-A), the running row offers 停止 wired to the cancel command', async () => {
    snapshot = baseSnapshot({
      needs: [{ sessionId: 'need-1', workspaceId: 'ws', kind: 'permission', summary: '等你授权', at: NOW - 60_000 }],
      fresh: [{ sessionId: 'done-1', workspaceId: 'ws', kind: 'done', summary: '做完了', at: NOW - 120_000 }],
    })
    processingMetas = [{ id: 'run-1', name: '正在跑', isProcessing: true, workspaceId: 'ws' }]
    render(tree())

    const user = await openBell()
    const panel = screen.getByTestId('topbar-notifications-panel')

    // Fresh + needs rows carry the 去 affordance; the ✓ was removed (W2-A).
    expect(within(panel).getAllByTestId('topbar-notification-go').length).toBe(2)

    // The running row carries 停止; clicking it issues the existing cancel
    // command and never navigates.
    const runningRow = within(panel).getByTestId('topbar-notification-stop')
    await user.click(runningRow)
    expect(cancelCalls).toEqual(['run-1'])
    expect(navigateCalls.length).toBe(0)
  })

  it('全部已读: appears only while unseen fresh rows exist and marks exactly those seen', async () => {
    snapshot = baseSnapshot({
      fresh: [
        { sessionId: 'done-1', workspaceId: 'ws', kind: 'done', summary: 'a', at: NOW - 120_000 },
        { sessionId: 'fail-1', workspaceId: 'ws', kind: 'failed', summary: 'b', at: NOW - 90_000 },
      ],
      seen: [{ sessionId: 'seen-1', workspaceId: 'ws', kind: 'done', summary: 'old', at: NOW - 9_000_000, seenAt: NOW - 8_000_000 }],
    })
    render(tree())

    const user = await openBell()
    const readAll = screen.getByTestId('topbar-notifications-read-all')
    await user.click(readAll)

    expect(markSeenCalls.length).toBe(1)
    expect(markSeenCalls[0]!.sort()).toEqual(['done-1', 'fail-1'])
    // Never touches the already-seen rows or needs items.
    expect(markSeenCalls[0]).not.toContain('seen-1')

    // The seen write landed in the main process — the next pull reflects it.
    snapshot = baseSnapshot({
      seen: [
        { sessionId: 'done-1', workspaceId: 'ws', kind: 'done', summary: 'a', at: NOW - 120_000, seenAt: NOW },
        { sessionId: 'fail-1', workspaceId: 'ws', kind: 'failed', summary: 'b', at: NOW - 90_000, seenAt: NOW },
        { sessionId: 'seen-1', workspaceId: 'ws', kind: 'done', summary: 'old', at: NOW - 9_000_000, seenAt: NOW - 8_000_000 },
      ],
    })
    // All fresh unseen gone → the entry disappears on the next open.
    cleanup()
    render(tree())
    await openBell()
    expect(screen.queryByTestId('topbar-notifications-read-all')).toBeNull()
    // The seen rows moved to 「看过的」 on the next open (K4-A).
    const seenGroup = screen.getByTestId('topbar-notifications-group-seen')
    const seenRows = within(seenGroup).getAllByTestId('topbar-notification-row')
    expect(seenRows.length).toBe(3)
  })

  it('fresh row click: deep links with the event message id, marks the row seen, collapses the panel', async () => {
    snapshot = baseSnapshot({
      fresh: [{ sessionId: 'fail-1', workspaceId: 'ws', kind: 'failed', summary: '没跑成', messageId: 'm-fail-1', at: NOW - 90_000 }],
    })
    render(tree())

    const user = await openBell()
    await user.click(screen.getByTestId('topbar-notification-row'))

    // The deep link carries the message (路由带 messageId).
    expect(navigateCalls).toEqual([`${routes.view.allSessions('fail-1', { focusMessage: 'm-fail-1' })}`])
    // The clicked event counts as seen (V3-A).
    expect(markSeenCalls).toEqual([['fail-1']])
    // The panel collapsed (controlled open).
    expect(screen.queryByTestId('topbar-notification-row')).toBeNull()
  })

  it('empty state: no badge, the quiet empty panel (no 全部已读)', async () => {
    snapshot = baseSnapshot()
    render(tree())

    expect(screen.queryByTestId('topbar-notifications-badge')).toBeNull()
    const user = await openBell()
    expect(screen.getByTestId('topbar-notifications-empty').textContent).toContain(i18n.t('topbar.notifications.emptyTitle'))
    expect(screen.queryByTestId('topbar-notifications-read-all')).toBeNull()
  })

  // POO-467 review B3: a repeated conversation — its OLD event sits in the
  // seen ledger while the NEW event is back as fresh. Identity is
  // (sessionId, messageId): the new row must render UNSEEN (watchable), and
  // the old row stays in 「看过的」.
  it('B3: a repeated conversation — the new event renders unseen beside the old seen row', async () => {
    snapshot = baseSnapshot({
      fresh: [{ sessionId: 'reuse-1', workspaceId: 'ws', kind: 'done', summary: '新事件', messageId: 'm-new', at: NOW - 10_000 }],
      seen: [{ sessionId: 'reuse-1', workspaceId: 'ws', kind: 'done', summary: '旧事件', messageId: 'm-old', at: NOW - 9_000_000, seenAt: NOW - 8_000_000 }],
    })
    render(tree())

    await openBell()
    const freshGroup = screen.getByTestId('topbar-notifications-group-fresh')
    const seenGroup = screen.getByTestId('topbar-notifications-group-seen')
    const freshRow = within(freshGroup).getByTestId('topbar-notification-row')
    const seenRow = within(seenGroup).getByTestId('topbar-notification-row')
    // The NEW event is not dimmed (it was never seen).
    expect(freshRow.getAttribute('data-seen')).toBeNull()
    expect(freshRow.getAttribute('data-session-id')).toBe('reuse-1')
    // The OLD row keeps its place in 看过的, dimmed.
    expect(seenRow.getAttribute('data-seen')).toBe('1')
    expect(within(seenRow).getByText('旧事件')).toBeTruthy()
  })

  // POO-467 review m1: a conversation waiting on the user that is ALSO
  // processing renders ONE row (needs), never a duplicate in 正在进行.
  it('m1: a needs row whose session is still processing never duplicates into 正在进行', async () => {
    snapshot = baseSnapshot({
      needs: [{ sessionId: 'busy-need', workspaceId: 'ws', kind: 'permission', summary: '等你授权', at: NOW - 60_000 }],
    })
    processingMetas = [{ id: 'busy-need', name: '挂着权限卡的在跑对话', isProcessing: true, workspaceId: 'ws' }]
    render(tree())

    await openBell()
    const panel = screen.getByTestId('topbar-notifications-panel')
    expect(within(panel).getAllByTestId('topbar-notification-row')).toHaveLength(1)
    expect(screen.queryByTestId('topbar-notifications-group-running')).toBeNull()
  })

  // POO-467 review M4: panel line 1 is 「项目 · 对话」 — the project name
  // resolves from the conversation's own attribution; without one the name
  // shows alone.
  it('M4: line 1 reads 项目 · 对话 when the project resolves, the name alone when it does not', async () => {
    stubOpenTabs = [
      POLO_TAB,
      {
        id: 'project-tab-1',
        appId: 'project',
        type: 'project',
        title: '飞书项目',
        project: {
          projectId: 'proj-1',
          name: '飞书项目',
          organizationProductSpaceId: 'space-x',
          myRole: 'member',
        },
      } as unknown as TabInstance,
    ]
    snapshot = baseSnapshot({
      needs: [
        { sessionId: 'with-proj', workspaceId: 'ws', kind: 'question', summary: '有个问题', projectId: 'proj-1', at: NOW - 60_000 },
        { sessionId: 'no-proj', workspaceId: 'ws', kind: 'question', summary: '也有个问题', projectId: 'proj-ghost', at: NOW - 61_000 },
      ],
    })
    // POO-467 review m4: the 正在进行 row joins the SAME 「项目 · 对话」
    // line — a running item carries projectId like every other group.
    processingMetas = [
      { id: 'run-proj', name: '正在跑', isProcessing: true, workspaceId: 'ws', projectId: 'proj-1', lastMessageAt: NOW - 30_000 },
    ]
    render(tree())

    await openBell()
    const needsGroup = screen.getByTestId('topbar-notifications-group-needs')
    const rows = within(needsGroup).getAllByTestId('topbar-notification-row')
    expect(within(rows[0]!).getByText('飞书项目 · with-proj')).toBeTruthy()
    expect(within(rows[1]!).getByText('no-proj')).toBeTruthy()
    const runningGroup = screen.getByTestId('topbar-notifications-group-running')
    expect(within(runningGroup).getByTestId('topbar-notification-row').textContent).toContain('飞书项目 · 正在跑')
  })

  // POO-467 K3 「看到就算看过」: a fresh row held ≥ half on screen for ~1 s
  // marks seen — the badge drops and the row DIMS IN PLACE (no jump while
  // the user looks at it). happy-dom has no live IntersectionObserver, so a
  // minimal controllable one is installed for this file and restored after.
  it('K3 eye rule: a fresh row on screen for ~1s dims in place and drops the badge', async () => {
    const seenEntries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>[] = []
    class MockIntersectionObserver {
      private callback: (entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>) => void
      observed: Element[] = []
      constructor(callback: (entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>) => void) {
        this.callback = callback
        MockIntersectionObserver.instances.push(this)
      }
      observe(element: Element): void {
        this.observed.push(element)
        seenEntries.push([])
      }
      unobserve(): void {}
      disconnect(): void {}
      emit(entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>): void {
        this.callback(entries)
      }
      static instances: MockIntersectionObserver[] = []
    }
    const originalObserver = (globalThis as Record<string, unknown>).IntersectionObserver
    ;(globalThis as Record<string, unknown>).IntersectionObserver = MockIntersectionObserver
    try {
      snapshot = baseSnapshot({
        fresh: [{ sessionId: 'eye-1', workspaceId: 'ws', kind: 'done', summary: '看一眼就算', messageId: 'm-eye', at: NOW - 30_000 }],
      })
      const { waitFor } = await import('@testing-library/react')
      render(tree())
      // The aggregate arrives via the async initial pull — settle first.
      await waitFor(() => expect(screen.getByTestId('topbar-notifications-badge').textContent).toBe('1'))

      const user = await openBell()
      const row = screen.getByTestId('topbar-notification-row')
      const observer = MockIntersectionObserver.instances.at(-1)!
      expect(observer.observed).toContain(row)

      // Half on screen → the 1 s timer arms…
      observer.emit([{ target: row, isIntersecting: true, intersectionRatio: 0.75 }])
      // …but scrolling away before the deadline cancels it.
      observer.emit([{ target: row, isIntersecting: false, intersectionRatio: 0 }])
      await new Promise(resolve => setTimeout(resolve, 1100))
      expect(markSeenCalls).toEqual([])

      // Back on screen, held past the deadline → seen.
      observer.emit([{ target: row, isIntersecting: true, intersectionRatio: 0.75 }])
      await new Promise(resolve => setTimeout(resolve, 1100))
      expect(markSeenCalls).toEqual([['eye-1']])
      // The row DIMS IN PLACE (seen while open — it did not jump groups).
      expect(row.getAttribute('data-seen')).toBe('1')
      expect(row.getAttribute('data-group')).toBe('fresh')
      // The badge number dropped at once (nothing unseen left → no badge).
      await waitFor(() => expect(screen.queryByTestId('topbar-notifications-badge')).toBeNull())
      void user
    } finally {
      ;(globalThis as Record<string, unknown>).IntersectionObserver = originalObserver
    }
  })
})
