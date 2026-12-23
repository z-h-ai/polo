/** POO-134: ChatInputZone × Goal wiring — the zone reads the per-session
 * goal atoms (default jotai store), renders the GoalStrip above the option
 * badges only while a non-terminal Goal projection exists, derives
 * goalModeActive from armed ∪ projection, routes the strip's pause/resume and
 * the menu's goal-end through AppShellContext.onGoalCommand, and lets a
 * second menu selection cancel the armed-but-unsent goal intent. The heavy
 * subtree (InputContainer) is stubbed; ActiveOptionBadges is a prop-capturing
 * stub exposing its goal callbacks as buttons. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getDefaultStore } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { GoalProjection, PlanItem, PlanRecord } from '@polo-ai/shared/protocol'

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

// Prop-capturing stub: exposes the goal callbacks as plain buttons so tests
// can drive the wiring without re-testing the menu internals.
let badgeProps: Record<string, unknown> | null = null
mock.module('@/components/app-shell/ActiveOptionBadges', () => ({
  // POO-221 D3: ChatInputZone imports these toolbar-slot pieces from the same
  // module; the stub only needs them to EXIST (the container is stubbed).
  resolveSessionStateBadge: () => undefined,
  PermissionModeDropdown: () => null,
  StateBadge: () => null,
  SessionInfoButton: () => null,
  ActiveOptionBadges: (props: Record<string, unknown>) => {
    badgeProps = props
    return createElement('div', { 'data-testid': 'active-option-badges-stub' },
      createElement('button', {
        type: 'button',
        'data-testid': 'stub-goal-toggle',
        onClick: () => (props.onGoalModeToggle as (() => void) | undefined)?.(),
      }),
      createElement('button', {
        type: 'button',
        'data-testid': 'stub-goal-end',
        onClick: () => (props.onGoalEnd as (() => void) | undefined)?.(),
      }),
    )
  },
}))

// onGoalCommand / onPlanResume land here (App.tsx owns the actual RPCs).
let goalCommandCalls: Array<[string, 'goalPause' | 'goalResume' | 'goalEnd']> = []
let planResumeCalls: string[] = []
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({
    onGoalCommand: (sessionId: string, command: 'goalPause' | 'goalResume' | 'goalEnd') => {
      goalCommandCalls.push([sessionId, command])
    },
    onPlanResume: (sessionId: string) => {
      planResumeCalls.push(sessionId)
    },
  }),
  useAppShellContext: () => {
    throw new Error('not used in this test')
  },
}))

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { ChatInputZone } = await import('../ChatInputZone')
const { goalProjectionAtomFamily, goalModeActiveAtomFamily, planProjectionAtomFamily } = await import('../../../../atoms/sessions')

const store = getDefaultStore()
let sessionSeq = 0

function projection(overrides: Partial<GoalProjection> = {}): GoalProjection {
  sessionSeq += 1
  const sessionId = `zone-goal-${sessionSeq}`
  return {
    revision: 1,
    sessionId,
    currentGoalId: 'goal-1',
    goal: {
      id: 'goal-1',
      sessionId,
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
    },
    ...overrides,
  }
}

function renderZone(sessionId: string) {
  return render(createElement(I18nextProvider, { i18n }, createElement(ChatInputZone, {
    sessionId,
    inputProps: {
      placeholder: '',
      disabled: true,
      currentModel: '',
      onSubmit: () => {},
      onInputChange: () => {},
    },
  })))
}

beforeEach(() => {
  cleanup()
  badgeProps = null
  goalCommandCalls = []
  planResumeCalls = []
})

afterEach(() => {
  cleanup()
})

describe('ChatInputZone × Goal 接线（POO-134）', () => {
  it('非终态投影：渲染 Goal 条，badges 收到 goalModeActive=goalRunning=true', () => {
    const p = projection()
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    renderZone(p.sessionId)
    expect(screen.getByTestId('goal-strip')).not.toBeNull()
    expect(badgeProps?.goalModeActive).toBe(true)
    expect(badgeProps?.goalRunning).toBe(true)
  })

  it('终态投影（无 currentGoalId）：journey #5 起保留只读 Goal 条，goalRunning=false', () => {
    const p = projection()
    delete (p as { currentGoalId?: string }).currentGoalId
    if (p.goal) p.goal.status = 'completed'
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    renderZone(p.sessionId)
    // Journey #5: the last record stays readable after the Goal ends — the
    // strip renders it read-only (no pause/resume actions) instead of
    // vanishing with the terminal projection.
    expect(screen.getByTestId('goal-strip')).not.toBeNull()
    expect(screen.queryByTestId('goal-strip-pause')).toBeNull()
    expect(screen.queryByTestId('goal-strip-resume')).toBeNull()
    expect(badgeProps?.goalRunning).toBe(false)
    expect(badgeProps?.goalModeActive).toBe(false)
  })

  it('armed（未发送）也点亮 goalModeActive，但不渲染 Goal 条', () => {
    const sessionId = `zone-armed-${sessionSeq + 1}`
    store.set(goalModeActiveAtomFamily(sessionId), true)
    renderZone(sessionId)
    expect(screen.queryByTestId('goal-strip')).toBeNull()
    expect(badgeProps?.goalModeActive).toBe(true)
    expect(badgeProps?.goalRunning).toBe(false)
  })

  it('未发送时再选可取消：toggle 点亮再熄灭 armed', () => {
    const sessionId = `zone-cancel-${sessionSeq + 1}`
    renderZone(sessionId)
    fireEvent.click(screen.getByTestId('stub-goal-toggle'))
    expect(store.get(goalModeActiveAtomFamily(sessionId))).toBe(true)
    expect(badgeProps?.goalModeActive).toBe(true)
    fireEvent.click(screen.getByTestId('stub-goal-toggle'))
    expect(store.get(goalModeActiveAtomFamily(sessionId))).toBe(false)
    expect(badgeProps?.goalModeActive).toBe(false)
  })

  it('Goal 条暂停按钮与菜单结束目标都汇入 onGoalCommand', () => {
    const p = projection()
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    renderZone(p.sessionId)
    fireEvent.click(screen.getByTestId('goal-strip-pause'))
    fireEvent.click(screen.getByTestId('stub-goal-end'))
    expect(goalCommandCalls).toEqual([
      [p.sessionId, 'goalPause'],
      [p.sessionId, 'goalEnd'],
    ])
  })

  it('FX3 (P2-3): structured input keeps the badge row controls — badges receive showModeAndState=undefined, toolbar slots drop', () => {
    const sessionId = `zone-structured-${sessionSeq + 1}`
    render(createElement(I18nextProvider, { i18n }, createElement(ChatInputZone, {
      sessionId,
      inputProps: {
        placeholder: '',
        disabled: true,
        currentModel: '',
        onSubmit: () => {},
        onInputChange: () => {},
        // A structured input renders StructuredInput instead of the toolbar —
        // the badge row must keep its own mode/state/信息 controls.
        structuredInput: {
          type: 'question',
          data: {
            requestId: 'req-1',
            sessionId,
            createdAt: 1,
            questions: [{
              id: 'q-1',
              header: 'Confirm',
              question: 'Proceed?',
              options: [{ id: 'opt-1', label: 'Yes', description: 'Go ahead' }],
            }],
          },
        },
      },
    })))

    // showModeAndState undefined → the ActiveOptionBadges default (true) keeps
    // the permission mode / state / 「信息」 controls alive on the badge row.
    expect(badgeProps?.showModeAndState).toBeUndefined()
  })

  it('paused 投影的继续按钮汇入 onGoalCommand(goalResume)', () => {
    const p = projection({
      currentGoalId: 'goal-1',
      goal: {
        id: 'goal-1',
        sessionId: 'zone-anything',
        anchorMessageId: 'm1',
        objective: 'Ship the renderer',
        supplementMessageIds: [],
        status: 'paused',
        pauseReason: 'manual',
        version: 2,
        runGeneration: 1,
        elapsedMs: 1200,
        criteria: [],
        todos: [],
        createdAt: 1,
        updatedAt: 2,
      },
    })
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    renderZone(p.sessionId)
    fireEvent.click(screen.getByTestId('goal-strip-resume'))
    expect(goalCommandCalls).toEqual([[p.sessionId, 'goalResume']])
  })
})

// ===========================================================================
// POO-481 U6: ChatInputZone × Plan wiring — the plan strip shares the goal
// strip's slot and the goal strip's collapsed line carries the plan step.
// ===========================================================================

let planItemSeq = 0
function planItem(content: string, status: PlanItem['status'], activeForm?: string): PlanItem {
  planItemSeq += 1
  return { id: `t${planItemSeq}`, content, status, credited: status === 'completed', ...(activeForm ? { activeForm } : {}) }
}

function planRecord(overrides: Partial<PlanRecord> = {}): PlanRecord {
  return {
    id: 'plan-1',
    status: 'active',
    objective: 'Build the onboarding page',
    items: [
      planItem('Lay out the header', 'completed'),
      planItem('Write the hero copy', 'in_progress', 'Writing the hero copy'),
      planItem('Wire the signup form', 'pending'),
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

describe('ChatInputZone × Plan 接线（POO-481 U6）', () => {
  it('goal 运行 + 清单在跑：Goal 折叠行换步骤文案加步数，仍一行（truncate），暂停/徽标不动', () => {
    const p = projection()
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    store.set(planProjectionAtomFamily(p.sessionId), { revision: 1, sessionId: p.sessionId, plan: planRecord() })
    renderZone(p.sessionId)
    // The goal's original objective gives the collapsed line to the plan step
    // (same copy PlanStrip would show: doing(activeForm) + step count).
    expect(screen.getByTestId('goal-strip-summary').textContent).toBe('Writing the hero copy…')
    expect(screen.getByTestId('goal-strip-plan-count').textContent).toBe('Step 2 of 3')
    // Still one line: the summary truncates; the count never wraps it.
    expect(screen.getByTestId('goal-strip-summary').className).toContain('truncate')
    // Goal controls untouched: pause button and status badge still render.
    expect(screen.getByTestId('goal-strip-pause')).not.toBeNull()
    expect(screen.getByTestId('goal-strip-status')).not.toBeNull()
    // PlanStrip itself yields the slot while the goal is live.
    expect(screen.queryByTestId('plan-strip')).toBeNull()
  })

  it('清单已暂停 + goal 运行中：折叠行不显示 doing（paused 优先于 running，plan 所有者裁决）', () => {
    const p = projection()
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    store.set(planProjectionAtomFamily(p.sessionId), {
      revision: 1,
      sessionId: p.sessionId,
      plan: planRecord({ status: 'paused', pauseReason: 'user_stop' }),
    })
    renderZone(p.sessionId)
    // The user sent an unrelated plain message while the list is paused — the
    // collapsed line keeps the plain step copy, never the doing copy.
    expect(screen.getByTestId('goal-strip-summary').textContent).toBe('Write the hero copy')
    expect(screen.getByTestId('goal-strip-plan-count').textContent).toBe('Step 2 of 3')
    // PlanStrip still yields the slot to the live goal record.
    expect(screen.queryByTestId('plan-strip')).toBeNull()
  })

  it('goal 暂停 + 清单 in_progress/awaiting 并存：折叠行取首个 awaiting 项文案（P2 边缘态）', () => {
    const p = projection({
      goal: {
        id: 'goal-1',
        sessionId: 'zone-anything',
        anchorMessageId: 'm1',
        objective: 'Ship the renderer',
        supplementMessageIds: [],
        status: 'paused',
        pauseReason: 'manual',
        version: 2,
        runGeneration: 1,
        elapsedMs: 1200,
        criteria: [],
        todos: [],
        createdAt: 1,
        updatedAt: 2,
      },
    })
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    store.set(planProjectionAtomFamily(p.sessionId), {
      revision: 1,
      sessionId: p.sessionId,
      plan: planRecord({
        items: [
          planItem('Lay out the header', 'completed'),
          planItem('Write the hero copy', 'in_progress'),
          planItem('Pick the hero image', 'awaiting_confirmation'),
          planItem('Wire the signup form', 'pending'),
        ],
      }),
    })
    renderZone(p.sessionId)
    // The live goal owns the slot (PlanStrip renders nothing) and the FIRST
    // awaiting item carries the collapsed line — the upstream in_progress
    // item must not swallow the awaiting row into the plain row.
    expect(screen.queryByTestId('plan-strip')).toBeNull()
    expect(screen.getByTestId('goal-strip-summary').textContent).toBe('Pick the hero image · waiting for you')
    expect(screen.getByTestId('goal-strip-plan-count')).not.toBeNull()
  })

  it('goal 展开面板首行放回原话', () => {
    const p = projection()
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    store.set(planProjectionAtomFamily(p.sessionId), { revision: 1, sessionId: p.sessionId, plan: planRecord() })
    renderZone(p.sessionId)
    fireEvent.click(screen.getByTestId('goal-strip-trigger'))
    expect(screen.getByTestId('goal-strip-plan-objective').textContent).toBe('Ship the renderer')
  })

  it('goal 模式无清单投影：折叠行保持原话，无任何 plan DOM（plan-pixel 金样钉无 goal 场景）', () => {
    const p = projection()
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    renderZone(p.sessionId)
    expect(screen.getByTestId('goal-strip-summary').textContent).toBe('Ship the renderer')
    expect(screen.queryByTestId('goal-strip-plan-count')).toBeNull()
    expect(screen.queryByTestId('plan-strip')).toBeNull()
  })

  it('无 goal + 活清单：PlanStrip 渲染；暂停清单继续按钮汇入 onPlanResume（fire-and-forget）', () => {
    const sessionId = `zone-plan-resume-${sessionSeq + 1}`
    store.set(planProjectionAtomFamily(sessionId), {
      revision: 1,
      sessionId,
      plan: planRecord({ status: 'paused', pauseReason: 'user_stop' }),
    })
    renderZone(sessionId)
    expect(screen.getByTestId('plan-strip')).not.toBeNull()
    expect(screen.getByTestId('plan-strip-resume').textContent).toBe('Resume')
    fireEvent.click(screen.getByTestId('plan-strip-resume'))
    expect(planResumeCalls).toEqual([sessionId])
    expect(goalCommandCalls).toEqual([])
  })

  it('goal 终态（只读回执）+ 活清单：PlanStrip 与只读 Goal 条并存', () => {
    const p = projection()
    delete (p as { currentGoalId?: string }).currentGoalId
    if (p.goal) p.goal.status = 'completed'
    store.set(goalProjectionAtomFamily(p.sessionId), p)
    store.set(planProjectionAtomFamily(p.sessionId), {
      revision: 1,
      sessionId: p.sessionId,
      plan: planRecord({ status: 'paused', pauseReason: 'user_stop' }),
    })
    renderZone(p.sessionId)
    // Journey #5 keeps the goal receipt readable; the live plan takes over the
    // working-state line beside it.
    expect(screen.getByTestId('goal-strip')).not.toBeNull()
    expect(screen.getByTestId('plan-strip')).not.toBeNull()
    expect(screen.getByTestId('plan-strip-resume')).not.toBeNull()
  })

  it('无清单投影（普通聊天）：PlanStrip 不产生任何 DOM', () => {
    const sessionId = `zone-plan-empty-${sessionSeq + 1}`
    renderZone(sessionId)
    expect(screen.queryByTestId('plan-strip')).toBeNull()
  })
})
