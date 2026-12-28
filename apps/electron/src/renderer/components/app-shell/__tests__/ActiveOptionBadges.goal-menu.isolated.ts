/** POO-134 → POO-567: the composer chip grows the Goal entries — a FIRST
 * row ("Goal mode") above the plan row and the two base modes, and, while a
 * Goal runs, a disabled entry plus a trailing "End goal" action. Goal stays
 * orthogonal to the permission callbacks: selecting it never touches
 * onPermissionModeChange/onPlanModeChange, and the armed chip reads
 * "Goal mode · <mode>". Q1-A single-chip contract: the popover carries the
 * plan overlay row (planMode toggle, orthogonal to the base modes) plus the
 * two base modes; 'safe' is retired (POO-565) and has no row.
 * Real Radix popover; only the theme hook is stubbed (import.meta.glob
 * breaks under bun). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:126.0) Gecko/20100101 Firefox/126.0',
      },
    },
  })
}
setupI18n()

mock.module('@/context/ThemeContext', () => ({ useTheme: () => ({ isDark: false }) }))
// SessionInfoPopover's module body touches window.electronAPI at import time
// and is irrelevant to the menu contract — stub at the module edge.
mock.module('@/components/app-shell/SessionInfoPopover', () => ({
  SessionInfoPopover: () => createElement('div', { 'data-testid': 'session-info-stub' }),
}))

// Edge stubs (shared-process pattern): the import graph pulls pdfjs and
// Sentry transitively; neither participates in the chip contract.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))

const { cleanup, fireEvent, render, waitFor } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { ActiveOptionBadges } = await import('../ActiveOptionBadges')
const { ModalProvider } = await import('@/context/ModalContext')

interface GoalMenuProps {
  permissionMode?: 'ask' | 'allow-all'
  planMode?: boolean
  goalModeActive?: boolean
  goalRunning?: boolean
  onGoalModeToggle?: () => void
  onGoalEnd?: () => void
  onPermissionModeChange?: (mode: 'ask' | 'allow-all') => void
  onPlanModeChange?: (value: boolean) => void
}

function tree(props: GoalMenuProps) {
  return createElement(I18nextProvider, { i18n }, createElement(ModalProvider, null,
    createElement(ActiveOptionBadges, {
      permissionMode: props.permissionMode ?? 'ask',
      onPermissionModeChange: props.onPermissionModeChange,
      planMode: props.planMode,
      onPlanModeChange: props.onPlanModeChange,
      goalModeActive: props.goalModeActive,
      goalRunning: props.goalRunning,
      onGoalModeToggle: props.onGoalModeToggle,
      onGoalEnd: props.onGoalEnd,
    })))
}

function findTrigger(): HTMLElement {
  const el = document.querySelector('[data-tutorial="permission-mode-dropdown"]')
  if (!el) throw new Error('permission-mode-dropdown trigger not found')
  return el as HTMLElement
}

function menuItem(id: string): HTMLElement | null {
  return document.querySelector(`[data-tutorial="permission-mode-${id}"]`)
}

async function openMenu(props: GoalMenuProps) {
  render(tree(props))
  await userEvent.setup().click(findTrigger())
  // Radix mounts the popover rows asynchronously on open.
  // POO-567: the chip offers the plan overlay row + the two base modes.
  await waitFor(() => expect(menuItem('ask')).not.toBeNull())
}

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

describe('模式芯片目标模式（POO-134 → POO-567 Q1-A）', () => {
  it('目标模式是第一行，位于计划行与两档权限模式之上', async () => {
    await openMenu({ onGoalModeToggle: mock(() => {}) })
    const items = Array.from(document.querySelectorAll('[data-tutorial^="permission-mode-"]:not([data-tutorial="permission-mode-dropdown"])'))
    expect(items[0].getAttribute('data-tutorial')).toBe('permission-mode-goal')
    const goalIndex = items.findIndex(el => el.getAttribute('data-tutorial') === 'permission-mode-goal')
    const planIndex = items.findIndex(el => el.getAttribute('data-tutorial') === 'permission-mode-plan')
    const askIndex = items.findIndex(el => el.getAttribute('data-tutorial') === 'permission-mode-ask')
    expect(goalIndex).toBeLessThan(planIndex)
    expect(planIndex).toBeLessThan(askIndex)
  })

  it('点击目标模式触发 onGoalModeToggle，不触碰权限/计划回调（正交）', async () => {
    const onGoalModeToggle = mock(() => {})
    const onPermissionModeChange = mock(() => {})
    const onPlanModeChange = mock(() => {})
    await openMenu({ onGoalModeToggle, onPermissionModeChange, onPlanModeChange })
    fireEvent.click(menuItem('goal')!)
    expect(onGoalModeToggle).toHaveBeenCalledTimes(1)
    expect(onPermissionModeChange).not.toHaveBeenCalled()
    expect(onPlanModeChange).not.toHaveBeenCalled()
  })

  it('未运行时没有「结束目标」入口', async () => {
    await openMenu({ goalRunning: false, onGoalModeToggle: mock(() => {}) })
    expect(menuItem('goal')).not.toBeNull()
    expect(menuItem('goal-end')).toBeNull()
  })

  it('Goal 运行中：目标模式项禁用不可选，尾部出现「结束目标」，点击先弹确认', async () => {
    const onGoalModeToggle = mock(() => {})
    const onGoalEnd = mock(() => {})
    await openMenu({ goalRunning: true, onGoalModeToggle, onGoalEnd })
    const goalItem = menuItem('goal') as HTMLButtonElement
    expect(goalItem.disabled).toBe(true)
    fireEvent.click(goalItem)
    expect(onGoalModeToggle).not.toHaveBeenCalled()
    expect(menuItem('goal-end')).not.toBeNull()
    fireEvent.click(menuItem('goal-end')!)
    // Journey #5: the command is NOT sent yet — the confirmation dialog is.
    expect(onGoalEnd).not.toHaveBeenCalled()
    await waitFor(() => expect(document.querySelector('[data-testid="goal-end-confirm"]')).not.toBeNull())
  })

  it('journey #5：确认框显式确认才下发 goalEnd；取消不下发任何命令', async () => {
    const onGoalEnd = mock(() => {})
    await openMenu({ goalRunning: true, onGoalEnd })
    fireEvent.click(menuItem('goal-end')!)
    await waitFor(() => expect(document.querySelector('[data-testid="goal-end-confirm"]')).not.toBeNull())

    // Cancel path: dialog closes, nothing is sent.
    fireEvent.click(document.querySelector('[data-testid="confirm-dialog-cancel"]')!)
    await waitFor(() => expect(document.querySelector('[data-testid="goal-end-confirm"]')).toBeNull())
    expect(onGoalEnd).not.toHaveBeenCalled()

    // Confirm path: exactly one command.
    await openMenu({ goalRunning: true, onGoalEnd })
    fireEvent.click(menuItem('goal-end')!)
    await waitFor(() => expect(document.querySelector('[data-testid="goal-end-confirm"]')).not.toBeNull())
    expect(document.querySelector('[data-testid="goal-end-confirm"]')!.textContent).toContain('cannot be undone')
    fireEvent.click(document.querySelector('[data-testid="confirm-dialog-action"]')!)
    await waitFor(() => expect(document.querySelector('[data-testid="goal-end-confirm"]')).toBeNull())
    expect(onGoalEnd).toHaveBeenCalledTimes(1)
  })

  it('armed 时芯片显示「目标模式 · <当前权限名>」', async () => {
    render(tree({ goalModeActive: true, permissionMode: 'ask' }))
    const trigger = findTrigger()
    expect(trigger.textContent).toContain('Goal mode')
    expect(trigger.textContent).toContain('Ask')
  })

  it('回归：权限模式切换仍走原回调；计划行走计划回调（正交）', async () => {
    const onPermissionModeChange = mock(() => {})
    const onPlanModeChange = mock(() => {})
    await openMenu({ onPermissionModeChange, onPlanModeChange })
    expect(menuItem('goal')).toBeNull()
    expect(menuItem('goal-end')).toBeNull()
    expect(menuItem('ask')).not.toBeNull()
    expect(menuItem('allow-all')).not.toBeNull()
    expect(menuItem('safe')).toBeNull()
    fireEvent.click(menuItem('allow-all')!)
    expect(onPermissionModeChange).toHaveBeenCalledWith('allow-all')
    expect(onPlanModeChange).not.toHaveBeenCalled()
  })

  it('计划行切换 planMode，不触碰权限回调；计划亮起时芯片读「计划」', async () => {
    const onPermissionModeChange = mock(() => {})
    const onPlanModeChange = mock(() => {})
    await openMenu({ onPermissionModeChange, onPlanModeChange })
    fireEvent.click(menuItem('plan')!)
    expect(onPlanModeChange).toHaveBeenCalledWith(true)
    expect(onPermissionModeChange).not.toHaveBeenCalled()
  })

  it('计划态芯片是安静灰：开关亮起显示计划名（Q2-B 无绿无色点）', async () => {
    render(tree({ planMode: true, permissionMode: 'ask' }))
    const trigger = findTrigger()
    expect(trigger.textContent).toContain('Plan')
    expect(trigger.className).toContain('text-foreground/60')
    expect(trigger.className).not.toContain('text-success')
  })
})
