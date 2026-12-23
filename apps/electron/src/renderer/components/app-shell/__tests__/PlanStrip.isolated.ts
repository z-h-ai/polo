/** POO-481 U6: PlanStrip contract — the read-only task-list bar above the
 * chat input. Pins the locked condition table (no list / terminal /
 * remaining=0 / stopped → nothing; a live goal yields the slot to GoalStrip;
 * paused BEFORE processing (U6 review, plan-owner ruling: a paused list is
 * never being worked on) → step + count + paused badge + the single 继续
 * action; processing → doing copy + running badge; an awaiting item → the
 * FIRST awaiting item's copy + reply badge; idle active fallback → same as
 * paused), the narrow-window classes (truncate label, shrink-0 count/badge,
 * nowrap row), and the fire-and-forget resume wiring.
 * Renders the real component with real i18n; no App/AppShell dependencies. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { GoalRecord, PlanItem, PlanRecord } from '@polo-ai/shared/protocol'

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

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { PlanStrip } = await import('../PlanStrip')

let itemSeq = 0
function item(content: string, status: PlanItem['status'], activeForm?: string): PlanItem {
  itemSeq += 1
  return { id: `t${itemSeq}`, content, status, credited: status === 'completed', ...(activeForm ? { activeForm } : {}) }
}

function plan(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-1',
    status: 'active',
    objective: 'Build the onboarding page',
    items: [
      item('Lay out the header', 'completed'),
      item('Write the hero copy', 'in_progress', 'Writing the hero copy'),
      item('Wire the signup form', 'pending'),
    ],
    noProgressRounds: 0,
    verificationFailures: 0,
    trace: [],
    writtenPaths: [],
    facts: [],
    createdAt: 1,
    updatedAt: 2,
    revision: 1,
    ...overrides,
  }
}

function goalRecord(overrides: Partial<GoalRecord> = {}): GoalRecord {
  return {
    id: 'goal-1',
    sessionId: 's1',
    anchorMessageId: 'm1',
    objective: 'Ship the renderer',
    supplementMessageIds: [],
    status: 'active',
    version: 1,
    runGeneration: 1,
    elapsedMs: 0,
    criteria: [],
    todos: [],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function tree(planRecord: PlanRecord | null, opts: { goal?: GoalRecord | null; isProcessing?: boolean; onResume?: () => void } = {}) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(PlanStrip, {
      plan: planRecord,
      goal: opts.goal ?? null,
      isProcessing: opts.isProcessing ?? false,
      onResume: opts.onResume,
    }),
  )
}

beforeEach(() => {
  cleanup()
  itemSeq = 0
})

afterEach(() => {
  cleanup()
})

describe('PlanStrip 渲染门槛（POO-481 U6 条件表 1-2）', () => {
  it('无清单（null）：不渲染', () => {
    const { container } = render(tree(null))
    expect(container.firstElementChild).toBeNull()
  })

  it('终态 completed / superseded：不渲染', () => {
    const a = render(tree(plan({ status: 'completed' })))
    expect(a.container.firstElementChild).toBeNull()
    a.unmount()
    const b = render(tree(plan({ status: 'superseded' })))
    expect(b.container.firstElementChild).toBeNull()
  })

  it('remaining=0（全部完成）：不渲染', () => {
    const { container } = render(tree(plan({
      items: [item('done step', 'completed')],
    })))
    expect(container.firstElementChild).toBeNull()
  })

  it('stopped（非自动续做终态）：不渲染', () => {
    const { container } = render(tree(plan({
      status: 'stopped',
      stopReason: 'no_progress',
      items: [item('blocked step', 'pending')],
    })))
    expect(container.firstElementChild).toBeNull()
  })

  it('goal 记录非终态：不渲染（GoalStrip 承接该槽位）', () => {
    const { container } = render(tree(plan(), { goal: goalRecord({ status: 'active' }) }))
    expect(container.firstElementChild).toBeNull()
  })

  it('goal 记录终态（journey #5 只读回执）：清单继续渲染', () => {
    render(tree(plan({ status: 'paused', pauseReason: 'user_stop' }), {
      goal: goalRecord({ status: 'completed' }),
    }))
    expect(screen.getByTestId('plan-strip')).not.toBeNull()
    expect(screen.getByTestId('plan-strip-resume')).not.toBeNull()
  })
})

describe('PlanStrip 四态文案与徽标（POO-481 U6 条件表 3-6）', () => {
  it('处理中：主文案 doing(activeForm)，徽标进行中，有步数无按钮', () => {
    render(tree(plan({ status: 'active' }), { isProcessing: true }))
    expect(screen.getByTestId('plan-strip-label').textContent).toBe('Writing the hero copy…')
    expect(screen.getByTestId('plan-strip-count').textContent).toBe('Step 2 of 3')
    expect(screen.getByTestId('plan-strip-status').textContent).toBe('Running')
    expect(screen.queryByTestId('plan-strip-resume')).toBeNull()
  })

  it('处理中且无 activeForm：回退 content', () => {
    render(tree(plan({
      items: [
        item('Lay out the header', 'completed'),
        item('Write the hero copy', 'in_progress'),
        item('Wire the signup form', 'pending'),
      ],
    }), { isProcessing: true }))
    expect(screen.getByTestId('plan-strip-label').textContent).toBe('Write the hero copy…')
  })

  it('等你确认：主文案 awaitingStep(content)，徽标「回复即可继续」，无步数无按钮', () => {
    render(tree(plan({
      status: 'active',
      items: [
        item('Lay out the header', 'completed'),
        item('Pick the hero image', 'awaiting_confirmation'),
        item('Wire the signup form', 'pending'),
      ],
    })))
    expect(screen.getByTestId('plan-strip-label').textContent).toBe('Pick the hero image · waiting for you')
    expect(screen.queryByTestId('plan-strip-count')).toBeNull()
    expect(screen.getByTestId('plan-strip-status').textContent).toBe('Reply to continue')
    expect(screen.queryByTestId('plan-strip-resume')).toBeNull()
  })

  it('边缘态（P2）：in_progress 与 awaiting 并存 → 取首个 awaiting 项，不落已暂停', () => {
    render(tree(plan({
      status: 'active',
      items: [
        item('Lay out the header', 'completed'),
        item('Write the hero copy', 'in_progress'),
        item('Pick the hero image', 'awaiting_confirmation'),
        item('Wire the signup form', 'pending'),
      ],
    })))
    // The still-in_progress item upstream must not swallow the row into the
    // paused branch — the FIRST awaiting item carries the copy.
    expect(screen.getByTestId('plan-strip-label').textContent).toBe('Pick the hero image · waiting for you')
    expect(screen.getByTestId('plan-strip-status').textContent).toBe('Reply to continue')
    expect(screen.queryByTestId('plan-strip-count')).toBeNull()
    expect(screen.queryByTestId('plan-strip-resume')).toBeNull()
    expect(screen.getByTestId('plan-strip-status').textContent).not.toContain('Paused')
  })

  it('已暂停：主文案 current.content + 步数，徽标 pausedRemaining(remaining)，继续按钮发 onResume', () => {
    const onResume = mock(() => {})
    render(tree(plan({ status: 'paused', pauseReason: 'user_stop' }), { onResume }))
    expect(screen.getByTestId('plan-strip-label').textContent).toBe('Write the hero copy')
    expect(screen.getByTestId('plan-strip-count').textContent).toBe('Step 2 of 3')
    expect(screen.getByTestId('plan-strip-status').textContent).toBe('Paused · 2 steps left')
    fireEvent.click(screen.getByTestId('plan-strip-resume'))
    expect(onResume).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('plan-strip-resume').textContent).toBe('Resume')
  })

  it('active 兜底（非处理中）：视同已暂停——同一文案、徽标与继续按钮', () => {
    const onResume = mock(() => {})
    render(tree(plan({ status: 'active' }), { onResume }))
    expect(screen.getByTestId('plan-strip-label').textContent).toBe('Write the hero copy')
    expect(screen.getByTestId('plan-strip-status').textContent).toBe('Paused · 2 steps left')
    expect(screen.getByTestId('plan-strip-resume')).not.toBeNull()
    fireEvent.click(screen.getByTestId('plan-strip-resume'))
    expect(onResume).toHaveBeenCalledTimes(1)
  })

  it('英文复数：remaining=1 走 _one（step left）', () => {
    render(tree(plan({
      status: 'paused',
      items: [
        item('Lay out the header', 'completed'),
        item('Write the hero copy', 'in_progress'),
        item('Wire the signup form', 'completed'),
      ],
    })))
    expect(screen.getByTestId('plan-strip-status').textContent).toBe('Paused · 1 step left')
  })
})

describe('PlanStrip paused 优先于 isProcessing（U6 审查，plan 所有者裁决）', () => {
  it('已暂停清单 + 处理中：仍显示已暂停行，不误报「正在做某步 · 进行中」', () => {
    // The user sent an unrelated plain message while the list is paused —
    // the list is NOT being worked on, so the paused row wins regardless of
    // isProcessing (a resume turn is unaffected: planResume flips the record
    // to active before the send, taking the doing row).
    render(tree(plan({ status: 'paused', pauseReason: 'user_stop' }), { isProcessing: true }))
    expect(screen.getByTestId('plan-strip-label').textContent).toBe('Write the hero copy')
    expect(screen.getByTestId('plan-strip-count').textContent).toBe('Step 2 of 3')
    expect(screen.getByTestId('plan-strip-status').textContent).toBe('Paused · 2 steps left')
    expect(screen.getByTestId('plan-strip-resume')).not.toBeNull()
    expect(screen.getByTestId('plan-strip-status').textContent).not.toContain('Running')
  })

  it('已暂停清单 + 非处理中：已暂停行（顺序调整回归）', () => {
    const onResume = mock(() => {})
    render(tree(plan({ status: 'paused', pauseReason: 'user_stop' }), { onResume }))
    expect(screen.getByTestId('plan-strip-label').textContent).toBe('Write the hero copy')
    expect(screen.getByTestId('plan-strip-count').textContent).toBe('Step 2 of 3')
    expect(screen.getByTestId('plan-strip-status').textContent).toBe('Paused · 2 steps left')
    expect(screen.getByTestId('plan-strip-resume')).not.toBeNull()
    fireEvent.click(screen.getByTestId('plan-strip-resume'))
    expect(onResume).toHaveBeenCalledTimes(1)
  })
})

describe('PlanStrip 窄窗规则（POO-481 U6）', () => {
  it('长步骤名不换行：label truncate + min-w-0，count/badge shrink-0，整行 nowrap', () => {
    render(tree(plan({
      status: 'paused',
      items: [
        item('给门诊药房做一个「门诊用药教育」小工具：单文件 HTML、五个页面（首页、患者建档、用药教育单、用药提醒设置、宣教资料库），中文界面', 'completed'),
        item('把超长步骤名也放进折叠行里并且不允许它把整条 strip 撑成两行——必须截断省略而不是换行，徽标和按钮都保持右缘不动', 'in_progress'),
        item('收尾自检', 'pending'),
      ],
    })))
    const strip = screen.getByTestId('plan-strip')
    const row = strip.firstElementChild as HTMLElement
    expect(row.className).toContain('whitespace-nowrap')
    const label = screen.getByTestId('plan-strip-label')
    expect(label.className).toContain('truncate')
    expect(label.className).toContain('min-w-0')
    expect(screen.getByTestId('plan-strip-count').className).toContain('shrink-0')
    expect(screen.getByTestId('plan-strip-status').className).toContain('shrink-0')
  })
})

describe('PlanStrip 形态对齐 GoalStrip（POO-481 U6）', () => {
  it('同一外框形态：rounded-lg 边框条 + mb-1.5，徽标复用 goal 徽标样式', () => {
    render(tree(plan({ status: 'active' }), { isProcessing: true }))
    const strip = screen.getByTestId('plan-strip')
    expect(strip.className).toContain('rounded-lg')
    expect(strip.className).toContain('border')
    expect(strip.className).toContain('mb-1.5')
    expect(screen.getByTestId('plan-strip-status').className).toContain('bg-success/10')
  })

  it('data-plan-status 暴露清单生命周期', () => {
    render(tree(plan({ status: 'paused' })))
    expect(screen.getByTestId('plan-strip').getAttribute('data-plan-status')).toBe('paused')
  })
})
