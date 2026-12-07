/** POO-301 D1/D4: the project tab's PanelSlot × semantics.
 *
 * - single panel + project tab (AppShellContext.isFramelessProjectTab) → NO ×
 *   at all: neither `common.close` nor any 返回首页 button in the panel
 *   header — the corner home button lives in the leftmost visible column
 *   (project-corner-home.tsx), never in the panel header;
 * - project tab, dual panels → one plain × per panel (`common.close`), each
 *   click removes ITS panel from the panelStack;
 * - Polo tab active → the × keeps its plain close behavior (closePanel);
 * - compact project single panel → no ×, and the `<` back-to-list button
 *   still calls closePanel (never anything else);
 * - POO-301 RT-03: in a dual-panel tree only the FIRST slot (no sash) keeps
 *   the shell's projectCornerHomeHost — the sash-carrying second slot's
 *   context override clears it (exactly one project-home-button), and the
 *   compact single slot keeps the host.
 *
 * POO-249's「× = 返回首页」wiring is gone: PanelSlot no longer touches
 * TabShellContext at all — the harness deliberately mounts NONE, and the
 * project-tab premise travels through AppShellContext only.
 *
 * MainContentPanel is stubbed (its page graph is not under test); the real
 * AppShellProvider wraps the slot, the panel-stack atoms run against jotai's
 * default store so `closePanel` is observable through `panelStackAtom`.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { panelStackAtom, type PanelStackEntry } from '@/atoms/panel-stack'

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
// rightSidebarButton (where PanelSlot injects — or withholds — the ×).
const { useAppShellContext: readPanelContext } = await import('@/context/AppShellContext')
mock.module('@/components/app-shell/MainContentPanel', () => ({
  MainContentPanel: () => {
    const { leadingAction, rightSidebarButton, projectCornerHomeHost } = readPanelContext() as {
      leadingAction?: ReactNode
      rightSidebarButton?: ReactNode
      projectCornerHomeHost?: string | null
    }
    return createElement('div', { 'data-testid': 'main-content-panel-stub' },
      createElement('div', { 'data-testid': 'panel-header-leading-stub' }, leadingAction ?? null),
      createElement('div', { 'data-testid': 'panel-header-actions-stub' }, rightSidebarButton ?? null),
      // POO-301 RT-03: expose the override context's corner-home host so the
      // dual-panel test can tell the first slot (host kept) from a later one
      // (host cleared → no duplicate project-home-button).
      createElement('div', {
        'data-testid': 'panel-corner-home-host-stub',
        'data-host': projectCornerHomeHost ?? 'none',
      }),
    )
  },
}))

const { AppShellProvider } = await import('@/context/AppShellContext')
const { TooltipProvider } = await import('@polo-ai/ui')
const { render, screen, cleanup, fireEvent } = await import('@testing-library/react')
const { PanelSlot } = await import('../PanelSlot')

const jotaiStore = getDefaultStore()

function makeEntry(id: string): PanelStackEntry {
  return {
    id,
    route: `allSessions/session/session-${id}`,
    proportion: 1,
    panelType: 'session',
    laneId: 'main',
  }
}

const ENTRY_A = makeEntry('panel-close-a')
const ENTRY_B = makeEntry('panel-close-b')

/** The shell context slice PanelSlot reads. `isFramelessProjectTab` is the
 * POO-301 channel that replaces the old TabShell read; `as never` mirrors the
 * old harness — the full AppShellContextType graph is exactly what these
 * tests must NOT need. `projectCornerHomeHost` defaults to 'panel' on a
 * project tab (the focused-mode layout that hosts the corner button on the
 * first panel — the exact premise RT-03 guards). */
function shellValue(isProjectTab: boolean, cornerHomeHost: string | null = isProjectTab ? 'panel' : null) {
  return {
    currentAdminUser: { username: 'member' },
    ...(isProjectTab ? { isFramelessProjectTab: true } : {}),
    projectCornerHomeHost: cornerHomeHost,
  } as never
}

function slotProps(entry: PanelStackEntry, isOnly: boolean, isCompact = false) {
  return {
    entry,
    isOnly,
    isFocusedPanel: true,
    isSidebarAndNavigatorHidden: false,
    isAtLeftEdge: true,
    isAtRightEdge: true,
    proportion: entry.proportion,
    isCompact,
  }
}

function tree(entry: PanelStackEntry, isOnly: boolean, isProjectTab: boolean, isCompact = false) {
  return createElement(I18nextProvider, { i18n },
    createElement(TooltipProvider, {
      delayDuration: 0,
      children: createElement(AppShellProvider, {
        value: shellValue(isProjectTab),
        children: createElement(PanelSlot, slotProps(entry, isOnly, isCompact)),
      } as never),
    }),
  )
}

/** Two sibling slots under ONE shell provider — the dual-panel desktop
 * shape: the second slot carries the sash PanelStackContainer renders before
 * every index > 0 panel (the first slot has none, like the real index 0). */
function treeDual(isProjectTab: boolean) {
  return createElement(I18nextProvider, { i18n },
    createElement(TooltipProvider, {
      delayDuration: 0,
      children: createElement(AppShellProvider, {
        value: shellValue(isProjectTab),
        children: createElement('div', null,
          createElement(PanelSlot, slotProps(ENTRY_A, false)),
          createElement(PanelSlot, {
            ...slotProps(ENTRY_B, false),
            sash: createElement('div', { 'data-testid': 'panel-sash' }),
          }),
        ),
      } as never),
    }),
  )
}

beforeEach(async () => {
  jotaiStore.set(panelStackAtom, [ENTRY_A])
  await i18n.changeLanguage('zh-Hans')
})
afterEach(cleanup)

function closeButtons() {
  return document.querySelectorAll<HTMLElement>(`[aria-label="${String(i18n.t('common.close'))}"]`)
}

/** The retired「× = 返回首页」shape resurfaces only through this copy — the
 * header must never carry a 返回首页-labeled control (the corner button lives
 * in the leftmost column, outside PanelSlot). */
function returnHomeButtons() {
  return document.querySelectorAll<HTMLElement>(`[aria-label="${String(i18n.t('projectTab.returnHome'))}"]`)
}

describe('PanelSlot × 关闭语义 (POO-301)', () => {
  it('项目页签单面板：头部无 ×——common.close 与返回首页按钮都不存在', () => {
    jotaiStore.set(panelStackAtom, [ENTRY_A])
    render(tree(ENTRY_A, true, true))

    expect(closeButtons().length).toBe(0)
    // The retired「× = 返回首页」shape stays gone from the panel header, and
    // the corner home button never renders here either.
    expect(returnHomeButtons().length).toBe(0)
    expect(screen.queryByTestId('project-home-button')).toBeNull()
    // The stack is untouched — there is no button to close the only panel.
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY_A.id)).toBe(true)
  })

  it('项目页签双面板：两个 × aria-label=关闭，各关各的面板', () => {
    jotaiStore.set(panelStackAtom, [ENTRY_A, ENTRY_B])
    render(treeDual(true))

    const buttons = closeButtons()
    expect(buttons.length).toBe(2)
    expect(returnHomeButtons().length).toBe(0)

    // The first × closes ENTRY_A only.
    fireEvent.click(buttons[0]!)
    let stack = jotaiStore.get(panelStackAtom)
    expect(stack.some(entry => entry.id === ENTRY_A.id)).toBe(false)
    expect(stack.some(entry => entry.id === ENTRY_B.id)).toBe(true)

    // The second × closes ENTRY_B — the stack empties. (This harness mounts
    // the slots directly and subscribes to nothing, so the DOM still holds
    // both ×; index [1] is ENTRY_B's.)
    fireEvent.click(closeButtons()[1]!)
    stack = jotaiStore.get(panelStackAtom)
    expect(stack.some(entry => entry.id === ENTRY_B.id)).toBe(false)
  })

  it('非项目页签单面板（RT-08）：× 仍是普通关闭（closePanel）', () => {
    render(tree(ENTRY_A, true, false))

    const button = closeButtons()[0]!
    expect(button).toBeTruthy()
    fireEvent.click(button)
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY_A.id)).toBe(false)
  })

  it('compact 项目单面板：无 ×，< 返回列表仍调 closePanel', () => {
    render(tree(ENTRY_A, true, true, true))

    expect(closeButtons().length).toBe(0)
    expect(returnHomeButtons().length).toBe(0)

    const backBtn = document.querySelector(`[aria-label="${String(i18n.t('common.backToList'))}"]`) as HTMLElement | null
    expect(backBtn).toBeTruthy()
    fireEvent.click(backBtn!)
    expect(jotaiStore.get(panelStackAtom).some(entry => entry.id === ENTRY_A.id)).toBe(false)
  })

  it('POO-301 RT-03：双面板树仅首槽保留角钮宿主——带 sash 的第二槽 host 清空', () => {
    jotaiStore.set(panelStackAtom, [ENTRY_A, ENTRY_B])
    render(treeDual(true))

    const stubs = document.querySelectorAll<HTMLElement>('[data-testid="panel-corner-home-host-stub"]')
    expect(stubs.length).toBe(2)
    // First slot (no sash — desktop index 0) keeps the shell's host: its
    // header carries the corner 返回首页 button (project-home-button).
    expect(stubs[0]!.getAttribute('data-host')).toBe('panel')
    // Second slot (sash) gets a cleared host — no duplicate project-home-button.
    expect(stubs[1]!.getAttribute('data-host')).toBe('none')
  })

  it('POO-301 RT-03：compact 单面板槽（无 sash）保留角钮宿主', () => {
    jotaiStore.set(panelStackAtom, [ENTRY_A])
    render(tree(ENTRY_A, true, true, true))

    const stub = document.querySelector<HTMLElement>('[data-testid="panel-corner-home-host-stub"]')
    expect(stub!.getAttribute('data-host')).toBe('panel')
  })
})
