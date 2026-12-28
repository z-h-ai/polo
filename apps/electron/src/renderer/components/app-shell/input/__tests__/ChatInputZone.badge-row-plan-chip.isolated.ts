/** POO-567 review P1-1 — the structured-input badge row keeps the plan chip
 * alive. When a structured input (question card etc.) replaces the toolbar,
 * ChatInputZone renders ActiveOptionBadges with showModeAndState=undefined;
 * the plan overlay state and its toggle must STILL be forwarded — otherwise
 * the chip shows the base-mode face while the plan overlay is on and clicking
 * the plan row flips nothing (the wiring was missing planMode/onPlanModeChange).
 * Real ActiveOptionBadges + real PlanModeChip; only the heavy subtree
 * (InputContainer) and irrelevant popover imports are stubbed. */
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
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
// import.meta.glob breaks under bun (same stub as the goal-menu test).
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, resolvedMode: 'light', shikiTheme: '' }),
  useOptionalTheme: () => undefined,
}))
mock.module('@/components/app-shell/input/InputContainer', () => ({
  InputContainer: () => createElement('div', { 'data-testid': 'input-container-stub' }),
}))
// SessionInfoPopover's module body touches window.electronAPI at import time
// and is irrelevant to the chip contract (same stub as the goal-menu test).
mock.module('@/components/app-shell/SessionInfoPopover', () => ({
  SessionInfoPopover: () => createElement('div', { 'data-testid': 'session-info-stub' }),
}))
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({}),
  useAppShellContext: () => {
    throw new Error('not used in this test')
  },
}))

const { cleanup, fireEvent, render, waitFor } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { ChatInputZone } = await import('../ChatInputZone')
const { ModalProvider } = await import('@/context/ModalContext')

const SESSION_ID = 'badge-row-plan-chip-1'

const questionInput = {
  type: 'question' as const,
  data: {
    requestId: 'q-1',
    sessionId: SESSION_ID,
    createdAt: 1,
    questions: [{
      id: 'q1',
      header: 'Confirm',
      question: 'Proceed?',
      options: [{ id: 'opt-1', label: 'Yes', description: '' }],
    }],
  },
}

function tree(props: {
  planMode?: boolean
  onPlanModeChange?: (value: boolean) => void
}) {
  return createElement(I18nextProvider, { i18n }, createElement(ModalProvider, null,
    createElement(ChatInputZone, {
      sessionId: SESSION_ID,
      permissionMode: 'ask',
      planMode: props.planMode,
      onPlanModeChange: props.onPlanModeChange,
      inputProps: {
        structuredInput: questionInput,
        value: '',
        onChange: () => {},
        onSend: () => {},
      } as never,
    })))
}

function findTrigger(): HTMLElement {
  const el = document.querySelector('[data-tutorial="permission-mode-dropdown"]')
  if (!el) throw new Error('permission-mode-dropdown trigger not found')
  return el as HTMLElement
}

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

describe('结构化输入态徽章行计划芯片接线（POO-567 review P1-1）', () => {
  it('问题卡显示且计划开时，徽章行芯片显示灰色计划面（非底档面）', async () => {
    render(tree({ planMode: true }))
    const trigger = findTrigger()
    const planLabel = i18n.t('mode.planDisplayName')
    expect(trigger.textContent).toContain(planLabel)
    // The plan face borrows the quiet gray of the old Explore chip.
    expect(trigger.className).toContain('bg-foreground/5')
    expect(trigger.className).not.toContain('bg-info/10')
  })

  it('点击计划行发出 setPlanMode（计划开 → 请求关闭）', async () => {
    const onPlanModeChange = mock(() => {})
    render(tree({ planMode: true, onPlanModeChange }))
    await userEvent.setup().click(findTrigger())
    await waitFor(() => {
      const row = document.querySelector('[data-tutorial="permission-mode-plan"]')
      if (!row) throw new Error('plan row not mounted yet')
    })
    fireEvent.click(document.querySelector('[data-tutorial="permission-mode-plan"]')!)
    expect(onPlanModeChange).toHaveBeenCalledTimes(1)
    expect(onPlanModeChange).toHaveBeenCalledWith(false)
  })
})
