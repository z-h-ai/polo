// POO-533 (M11, RC-04 / RC-05 / VA-06) + POO-536 (r2 定案 W6-a/W7-a, VA-05 /
// VA-07) — the step-list guard points and the decided row form for the
// delegate parent row. Fixed fixture: 1 delegate parent row + 3 sub-activities
// + 2 plain steps. Assertions:
//   - collapsed count badge counts TOP-LEVEL steps only (3, not 6)
//   - the collapsed preview goes through turnCard.stepsCompleted (never the
//     delegate task text)
//   - a sub-activity error does NOT add to the error count
//   - hasNoMeaningfulWork reads top-level only (a card with an error
//     sub-activity but a completed delegate parent still renders)
//   - formatToolInput is EMPTY for the delegate row (no tier / task / model /
//     reason leakage in any row text)
//   - each delegation row carries the decided badge — 「子智能体」 (zh-Hans) /
//     'Subagent' (en); a pre_deliver_check row carries 「核对」 / 'Verify';
//     an unknown kind marker falls back to the per-delegation badge
//   - the row's text content is exactly badge + item title (chevron and
//     status icon are svg) — no duration, no token count
//   - VA-07: the row uses the SAME status icons as any step — completed
//     checkmark (svg.text-success), running spinner, error (svg.text-
//     destructive)
//   - the parent row expands IN PLACE (children + their own detail buttons
//     appear on click) and has NO "open details" button of its own
// Harness family: TurnCard.automation-pill.isolated.tsx (real TurnCard;
// markdown, motion and pdf.js mocked at their boundaries; REAL shared i18n).
// Run per-file:
//   bun test --isolate ./packages/ui/src/components/chat/__tests__/TurnCard.delegate-guard.isolated.tsx
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const MOTION_ONLY_PROPS = ['initial', 'animate', 'exit', 'transition', 'variants', 'whileHover', 'whileTap', 'whileFocus', 'whileDrag', 'whileInView', 'layout', 'layoutId']
const stripMotionProps = (props: Record<string, unknown>) => {
  const rest = { ...props }
  for (const key of MOTION_ONLY_PROPS) delete rest[key]
  return rest
}
const passthrough =
  (tag: 'div' | 'span') =>
    ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      createElement(tag, { ...stripMotionProps(rest) }, children)

mock.module('../../markdown/index.ts', () => ({
  Markdown: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ShallowMemoMarkdown: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  StreamingMarkdown: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  CollapsibleMarkdownProvider: ({ children }: { children?: ReactNode }) => children,
}))
mock.module('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: ReactNode }) => children,
  motion: { div: passthrough('div'), span: passthrough('span') },
  easeIn: (t: number) => t,
  easeOut: (t: number) => t,
  easeInOut: (t: number) => t,
  animate: () => ({ stop: () => {} }),
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

const { render, screen, fireEvent, cleanup, act } = await import('@testing-library/react')
const { TurnCard } = await import('../TurnCard')
const { PlatformProvider } = await import('../../../context/PlatformContext')
import type { ActivityItem, ResponseContent } from '../TurnCard'

const SESSION = 'sess-delegate-guard'

// The delegate row's RAW protocol input — every value here is FORBIDDEN in
// any rendered text (RC-04/RC-05: no tier, no task, no model, no reason).
const TIER_VALUE = 'runner-TIER-VALUE'
const TASK_VALUE = 'SECRET-TASK-TEXT find all risk clauses'
const MODEL_VALUE = 'secret-model-NAME'
const REASON_VALUE = 'SECRET-REASON-TEXT'

let counter = 0
function activity(partial: Partial<ActivityItem> & { timestamp: number }): ActivityItem {
  counter += 1
  return {
    id: `act-${counter}`,
    type: 'tool',
    status: 'completed',
    toolName: 'Read',
    toolUseId: `tu-${counter}`,
    depth: 0,
    ...partial,
  } as ActivityItem
}

/** 1 delegate parent + 3 sub-activities + 2 plain steps. */
function fixtureActivities(): ActivityItem[] {
  const delegate = activity({
    toolName: 'delegate',
    toolInput: { title: '劳动合同-01.pdf', task: TASK_VALUE, tier: TIER_VALUE, model: MODEL_VALUE, reason: REASON_VALUE },
    status: 'completed',
    timestamp: 10,
  })
  const sub = (toolName: string, status: ActivityItem['status']) => activity({
    toolName,
    parentId: delegate.toolUseId,
    status,
    toolInput: { title: TASK_VALUE, tier: TIER_VALUE, model: MODEL_VALUE },
    timestamp: 11,
  })
  return [
    activity({ toolName: 'Grep', status: 'completed', timestamp: 1 }),
    activity({ toolName: 'Read', status: 'completed', timestamp: 2 }),
    delegate,
    sub('project_context_search', 'completed'),
    sub('project_context_read', 'completed'),
    sub('project_context_grep', 'completed'),
  ]
}

function cardEl(props: {
  activities: ActivityItem[]
  response?: ResponseContent | null
  isStreaming: boolean
  isComplete: boolean
  isExpanded?: boolean
}) {
  return createElement(
    I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactNode }) => React.ReactElement,
    { i18n },
    createElement(
      PlatformProvider as unknown as (props: { children?: ReactNode }) => React.ReactElement,
      null,
      createElement(TurnCard, {
        sessionId: SESSION,
        turnId: 'turn-delegate-guard',
        activities: props.activities,
        ...(props.response ? { response: props.response } : {}),
        isStreaming: props.isStreaming,
        isComplete: props.isComplete,
        ...(props.isExpanded !== undefined ? { isExpanded: props.isExpanded } : {}),
        // The details affordance rides this callback — provided here so the
        // "delegate parent has NO open-details button" assertion is real.
        onOpenActivityDetails: () => {},
        animateResponse: false,
      } as never),
    ),
  )
}

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

describe('TurnCard delegate guard points (POO-533 M11)', () => {
  it('collapsed count badge counts TOP-LEVEL steps only (3, one delegation = 1)', () => {
    const { container } = render(cardEl({
      activities: fixtureActivities(),
      isStreaming: false,
      isComplete: true,
      isExpanded: false,
    }))
    const badge = container.querySelector('span.tabular-nums')
    expect(badge?.textContent).toBe('3')
  })

  it('collapsed preview never carries the delegate task text', () => {
    const { container } = render(cardEl({
      activities: fixtureActivities(),
      isStreaming: false,
      isComplete: true,
      isExpanded: false,
    }))
    expect(container.textContent).not.toContain(TASK_VALUE)
    expect(container.textContent).not.toContain(TIER_VALUE)
    expect(container.textContent).not.toContain(MODEL_VALUE)
    expect(container.textContent).not.toContain(REASON_VALUE)
  })

  it('expanded: the delegate row is the decided badge + item title + status icon, and NO raw input anywhere', () => {
    const { container } = render(cardEl({
      activities: fixtureActivities(),
      isStreaming: false,
      isComplete: true,
      isExpanded: true,
    }))
    expect(container.textContent).toContain('劳动合同-01.pdf')
    // POO-536 (r2 W7-a): the per-delegation badge renders the decided key
    // (en default here; the zh-Hans wording is pinned below).
    expect(screen.getByText('Subagent')).toBeTruthy()
    // RC-04/RC-05: no protocol field value anywhere in the expanded list.
    expect(container.textContent).not.toContain(TASK_VALUE)
    expect(container.textContent).not.toContain(TIER_VALUE)
    expect(container.textContent).not.toContain(MODEL_VALUE)
    expect(container.textContent).not.toContain(REASON_VALUE)
    // No duration / token stats for the delegate row (it has no
    // taskOutputData by design — the口径 is don't show them).
    expect(container.textContent).not.toContain('tokens')
  })

  it('expanded (zh-Hans): the delegation row text is exactly badge 「子智能体」 + item title, with a status icon and NO open-details of its own', async () => {
    await i18n.changeLanguage('zh-Hans')
    const { container } = render(cardEl({
      activities: fixtureActivities(),
      isStreaming: false,
      isComplete: true,
      isExpanded: true,
    }))
    const badge = screen.getByText('子智能体')
    const headerRow = badge.parentElement as HTMLElement
    // The row's ONLY text is the badge and the item title — chevron and
    // status icon are svg, no duration, no token count, no inline input text.
    expect((headerRow.textContent ?? '').replace(/\s+/g, '')).toBe('子智能体劳动合同-01.pdf')
    // VA-07: completed uses the shared completed icon (green checkmark svg).
    // Scoped to text-success so the assertion targets the STATUS icon, not
    // the leading chevron.
    expect(headerRow.querySelector('svg.text-success')).toBeTruthy()
    expect(headerRow.querySelector('div[role="button"]')).toBeNull()
  })

  it('VA-07: the delegate row uses the same status icons as any step — running spinner, error destructive', async () => {
    // Pin the language: the afterEach reset is not awaited, so a test that
    // follows a zh-Hans test may otherwise start before the switch lands.
    await i18n.changeLanguage('en')
    const running = activity({
      toolName: 'delegate',
      toolInput: { title: '劳动合同-running.pdf', task: TASK_VALUE, tier: TIER_VALUE },
      status: 'running',
      timestamp: 5,
    })
    render(cardEl({
      activities: [running],
      isStreaming: false,
      isComplete: false,
      isExpanded: true,
    }))
    const runningRow = screen.getByText('Subagent').parentElement as HTMLElement
    // running → the shared spinner (role="status"), same as any running step.
    expect(runningRow.querySelector('[role="status"]')).toBeTruthy()
    cleanup()

    const failed = activity({
      toolName: 'delegate',
      toolInput: { title: '劳动合同-error.pdf', task: TASK_VALUE, tier: TIER_VALUE },
      status: 'error',
      timestamp: 6,
    })
    const errorRender = render(cardEl({
      activities: [failed],
      // A lone errored tool with no response hides the whole card
      // (hasNoMeaningfulWork) — carry a response so the row itself renders.
      response: { text: '部分未完成。', isStreaming: false, messageId: 'm-err' },
      isStreaming: false,
      isComplete: true,
      isExpanded: true,
    }))
    const errorRow = screen.getByText('Subagent').parentElement as HTMLElement
    // error → the shared destructive icon (XCircle svg), same as any failed
    // step. Scoped to the svg so the title's destructive text class cannot
    // satisfy the assertion.
    expect(errorRow.querySelector('svg.text-destructive')).toBeTruthy()
    expect(errorRender.container.textContent).not.toContain('tokens')
    errorRender.unmount()
  })

  it('a pre_deliver_check row carries the 「核对」 badge; an unknown kind marker falls back to the per-delegation badge', async () => {
    await i18n.changeLanguage('zh-Hans')
    const verifyRow = activity({
      toolName: 'delegate',
      toolInput: { title: '交回内容抽查', kind: 'pre_deliver_check', task: TASK_VALUE, tier: TIER_VALUE, model: MODEL_VALUE, reason: REASON_VALUE },
      status: 'completed',
      timestamp: 5,
    })
    const oddRow = activity({
      toolName: 'delegate',
      toolInput: { title: 'odd-kind-marker', kind: 'pre_deliver_check_typo' },
      status: 'completed',
      timestamp: 6,
    })
    const { container } = render(cardEl({
      activities: [...fixtureActivities(), verifyRow, oddRow],
      isStreaming: false,
      isComplete: true,
      isExpanded: true,
    }))
    // Per-delegation rows (the fixture's row + the unknown-kind fallback)…
    expect(screen.getAllByText('子智能体').length).toBe(2)
    // …and the pre-deliver check row gets its own badge.
    expect(screen.getByText('核对')).toBeTruthy()
    expect(screen.getByText('交回内容抽查')).toBeTruthy()
    // The verify row carries no protocol values either (RC-04).
    expect(container.textContent).not.toContain(TIER_VALUE)
    expect(container.textContent).not.toContain(MODEL_VALUE)
    expect(container.textContent).not.toContain(REASON_VALUE)
  })

  it('expanded: the delegate parent row has NO open-details button', async () => {
    // Pin the language: badge-word assertions below (Subagent) need the en
    // pack — the afterEach reset is not awaited (see the VA-07 test).
    await i18n.changeLanguage('en')
    const { container } = render(cardEl({
      activities: [
        activity({ toolName: 'Task', toolInput: { description: 'legacy task', subagent_type: 'worker' }, status: 'completed', timestamp: 1 }),
        (() => {
          const delegate = activity({
            toolName: 'delegate',
            toolInput: { title: '劳动合同-02.pdf', task: TASK_VALUE, tier: TIER_VALUE, model: MODEL_VALUE, reason: REASON_VALUE },
            status: 'completed',
            timestamp: 2,
          })
          return delegate
        })(),
      ],
      isStreaming: false,
      isComplete: true,
      isExpanded: true,
    }))
    // Rows with details affordances: only the legacy Task row (1). The
    // delegate parent row renders none.
    const detailButtons = Array.from(container.querySelectorAll('div[role="button"]'))
    expect(detailButtons.length).toBe(1)
    // Non-delegate groups keep their subagent_type badge — the legacy row
    // itself must not pick up the delegate badge wording (VA-05 regression
    // pin). Scoped to the legacy row: the fixture's delegate row legitimately
    // renders its own 'Subagent' badge.
    const workerBadge = screen.getByText('worker')
    expect(workerBadge.parentElement?.textContent).not.toContain('Subagent')
  })

  it('the delegate parent row expands IN PLACE: children (with their own detail buttons) appear on click', async () => {
    const { container } = render(cardEl({
      activities: fixtureActivities(),
      isStreaming: false,
      isComplete: true,
      isExpanded: true,
    }))
    // The group starts collapsed: only the 2 plain rows carry detail buttons;
    // the delegate parent has none and its children are not rendered.
    expect(container.querySelectorAll('div[role="button"]').length).toBe(2)
    const headerRow = screen.getByText('Subagent').parentElement as HTMLElement
    await act(async () => {
      fireEvent.click(headerRow)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    // The 3 sub-activities joined the list, each with its own open-details
    // button — the parent row itself gained none (2 + 3, still no parent one).
    expect(container.querySelectorAll('div[role="button"]').length).toBe(5)
  })

  it('a sub-activity error does NOT inflate the error count or hide the card', () => {
    const activities = fixtureActivities().map(a => {
      // The LAST sub-activity fails — the delegate parent itself completed.
      if (a.toolName === 'project_context_grep') return { ...a, status: 'error' as const }
      return a
    })
    const { container } = render(cardEl({
      activities,
      response: { text: '对照表写好了。', isStreaming: false, messageId: 'm-1' },
      isStreaming: false,
      isComplete: true,
      isExpanded: false,
    }))
    // The card renders (hasNoMeaningfulWork reads top-level only)…
    expect(container.textContent).toContain('对照表写好了')
    // …and the error count suffix (N errors) does NOT count the sub-activity.
    expect(container.textContent).not.toMatch(/1 error/)
  })

  it('formatToolInput returns empty for the delegate row (both spellings)', async () => {
    // The helper is module-private; the observable contract is the rendered
    // row (covered above). Here we pin the source rule directly so a refactor
    // that drops the special case fails loudly.
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const source = readFileSync(fileURLToPath(new URL('../TurnCard.tsx', import.meta.url)), 'utf8')
    expect(source).toContain("toolName === 'delegate' || toolName === 'mcp__session__delegate'")
  })
})
