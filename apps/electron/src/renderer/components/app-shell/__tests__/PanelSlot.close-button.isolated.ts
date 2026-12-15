/** POO-301 D1/D4 (kept after POO-393 U2 retired the corner 返回首页 button):
 * the project tab's PanelSlot × semantics.
 *
 * - single panel + project tab (AppShellContext.isFramelessProjectTab) → NO ×
 *   at all: the removal of the ambiguous「× = 返回首页」affordance is the
 *   standing behavior (the button's home — the corner host — is retired, but
 *   the × never returns on a single-panel project tab);
 * - project tab, dual panels → one plain × per panel (`common.close`), each
 *   click removes ITS panel from the panelStack;
 * - Polo tab active → the × keeps its plain close behavior (closePanel);
 * - compact project single panel → no ×, and the `<` back-to-list button
 *   still calls closePanel (never anything else);
 * - POO-393 U2: NO 返回首页-labeled control ever renders inside a panel slot —
 *   the corner button is retired everywhere.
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
 * POO-301 channel (the flag keeps its historical name); `as never` mirrors the
 * old harness — the full AppShellContextType graph is exactly what these
 * tests must NOT need. */
function shellValue(isProjectTab: boolean) {
  return {
    currentAdminUser: { username: 'member' },
    ...(isProjectTab ? { isFramelessProjectTab: true } : {}),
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

/** The retired「× = 返回首页」shape and the retired corner button resurface
 * only through this copy — a panel slot must never carry a 返回首页-labeled
 * control (POO-393 U2 retired the button everywhere). */
function returnHomeButtons() {
  return document.querySelectorAll<HTMLElement>(`[aria-label="${String(i18n.t('projectTab.returnHome'))}"]`)
}

describe('PanelSlot × 关闭语义 (POO-301, kept by POO-393)', () => {
  it('项目页签单面板：头部无 ×——common.close 与返回首页按钮都不存在', () => {
    jotaiStore.set(panelStackAtom, [ENTRY_A])
    render(tree(ENTRY_A, true, true))

    expect(closeButtons().length).toBe(0)
    // The retired「× = 返回首页」shape stays gone from the panel header, and
    // the (now-retired) corner home button never renders here either.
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

  it('POO-393 U2：双面板树两槽的上下文都不携带 corner-home 宿主痕迹', () => {
    jotaiStore.set(panelStackAtom, [ENTRY_A, ENTRY_B])
    render(treeDual(true))

    expect(screen.queryByTestId('panel-corner-home-host-stub')).toBeNull()
    expect(returnHomeButtons().length).toBe(0)
  })
})
