/** POO-481 PLAN-UI-09 — the plan-strip pixel contract: a session that never
 * calls the todo tool (no plan projection) renders a ChatInputZone DOM that
 * is BYTE-FOR-BYTE the pre-U6 golden sample. The PlanStrip slot is additive —
 * it may only appear when a live plan projection exists, so chat-only
 * sessions keep the v0.91.0 composer zone untouched.
 *
 * Golden sample: `fixtures/chat-input-zone-no-plan.golden.html` — captured at
 * the pre-U6 HEAD (61f7e6aa0) with the exact harness below. Regenerate ONLY
 * deliberately via `POLO_PLAN_PIXEL_CAPTURE=1` (same rule as a snapshot
 * update flag); the committed mode always asserts strict equality, so any
 * plan-driven DOM drift in a chat-only session fails here. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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
mock.module('@/components/app-shell/input/InputContainer', () => ({
  InputContainer: () => createElement('div', { 'data-testid': 'input-container-stub' }),
}))
mock.module('@/components/app-shell/ActiveOptionBadges', () => ({
  resolveSessionStateBadge: () => undefined,
  PermissionModeDropdown: () => null,
  StateBadge: () => null,
  SessionInfoButton: () => null,
  ActiveOptionBadges: () => createElement('div', { 'data-testid': 'active-option-badges-stub' }),
}))
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({}),
  useAppShellContext: () => {
    throw new Error('not used in this test')
  },
}))

const { cleanup, render } = await import('@testing-library/react')
const { ChatInputZone } = await import('../ChatInputZone')

const GOLDEN_PATH = join(import.meta.dir, 'fixtures', 'chat-input-zone-no-plan.golden.html')

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

/** The zone under contract: NO goal projection, NO plan projection — a plain chat session. */
function renderPlainZone() {
  return render(createElement(I18nextProvider, { i18n }, createElement(ChatInputZone, {
    sessionId: 'zone-plan-pixel',
    inputProps: {
      placeholder: '',
      disabled: true,
      currentModel: '',
      onSubmit: () => {},
      onInputChange: () => {},
    },
  })))
}

describe('ChatInputZone plan 像素契约（POO-481 PLAN-UI-09）', () => {
  it('无 plan 投影：DOM 与改前金样逐字节一致', () => {
    const { container } = renderPlainZone()
    const html = container.innerHTML

    if (process.env.POLO_PLAN_PIXEL_CAPTURE === '1') {
      writeFileSync(GOLDEN_PATH, html)
      console.log(`[plan-pixel] golden sample written: ${GOLDEN_PATH}`)
      return
    }

    const golden = readFileSync(GOLDEN_PATH, 'utf8')
    expect(html).toBe(golden)
    // And the golden itself is the no-strip shape: no plan strip and no goal
    // strip may appear in a session that has neither projection.
    expect(golden).not.toContain('plan-strip')
    expect(golden).not.toContain('goal-strip')
  })
})
