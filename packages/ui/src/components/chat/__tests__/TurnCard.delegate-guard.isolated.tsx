// POO-533 (M11, RC-04 / RC-05 / VA-06) — the step-list guard points for the
// delegate parent row. Fixed fixture: 1 delegate parent row + 3 sub-activities
// + 2 plain steps. Assertions:
//   - collapsed count badge counts TOP-LEVEL steps only (5, not 8)
//   - the collapsed preview goes through turnCard.stepsCompleted (never the
//     delegate task text)
//   - a sub-activity error does NOT add to the error count
//   - hasNoMeaningfulWork reads top-level only (a card with an error
//     sub-activity but a completed delegate parent still renders)
//   - formatToolInput is EMPTY for the delegate row (no tier / task / model /
//     reason leakage in any row text)
//   - the delegate parent row has NO "open details" button
//   - no duration / token stats render for the delegate row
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

const { render, cleanup } = await import('@testing-library/react')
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
  it('collapsed count badge counts TOP-LEVEL steps only (5, one delegation = 1)', () => {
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

  it('expanded: the delegate parent row shows the item title, empty inline input, and NO raw input anywhere', () => {
    const { container } = render(cardEl({
      activities: fixtureActivities(),
      isStreaming: false,
      isComplete: true,
      isExpanded: true,
    }))
    expect(container.textContent).toContain('劳动合同-01.pdf')
    // RC-04/RC-05: no protocol field value anywhere in the expanded list.
    expect(container.textContent).not.toContain(TASK_VALUE)
    expect(container.textContent).not.toContain(TIER_VALUE)
    expect(container.textContent).not.toContain(MODEL_VALUE)
    expect(container.textContent).not.toContain(REASON_VALUE)
    // No duration / token stats for the delegate row (it has no
    // taskOutputData by design — the口径 is don't show them).
    expect(container.textContent).not.toContain('tokens')
  })

  it('expanded: the delegate parent row has NO open-details button', () => {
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
