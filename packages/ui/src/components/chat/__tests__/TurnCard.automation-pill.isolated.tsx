// POO-496 B1 — the automations_* task pill is visible WITHOUT expanding the
// turn's activities (spec §3 第 3、4 步: the pill hangs in the conversation
// flow, not inside the collapsed「步骤」group). The pill rows are derived from
// sortedActivities and rendered under the steps block, above the response —
// same family as UsedSkillsRow / DistillSuggestionCard. In the EXPANDED list
// the same tools render as generic tool rows, so each pill testid appears
// exactly once in the document.
// Harness family: TurnCard.todo-awaiting.isolated.tsx / TurnCard.stream-
// markdown-preview.isolated.ts (real TurnCard; markdown, motion and pdf.js
// mocked at their boundaries; REAL shared i18n so the zh copy is verbatim).
// Run per-file:
//   bun test ./packages/ui/src/components/chat/__tests__/TurnCard.automation-pill.isolated.tsx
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

// TurnCard's module graph pulls the heavy chains — stub them at their
// boundaries (same shapes as the todo-awaiting / stream-markdown recipes).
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

const SESSION = 'sess-pill'

function automationActivity(partial: Partial<ActivityItem> & { id: string; timestamp: number }): ActivityItem {
  return {
    type: 'tool',
    status: 'running',
    toolName: 'mcp__session__automations_create',
    toolInput: { name: '经营周报' },
    ...partial,
  } as ActivityItem
}

const createResultJson = JSON.stringify({
  ok: true,
  automationId: 'pa-1',
  name: '经营周报',
  kind: 'scheduled',
  enabled: true,
  nextRunAt: '2026-12-28T01:00:00.000Z',
  firstRunStarted: true,
  sessionId: 'run-s-1',
})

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
        turnId: 'turn-pill',
        activities: props.activities,
        ...(props.response ? { response: props.response } : {}),
        isStreaming: props.isStreaming,
        isComplete: props.isComplete,
        ...(props.isExpanded !== undefined ? { isExpanded: props.isExpanded } : {}),
        animateResponse: false,
      } as never),
    ),
  )
}

const pillsOf = (container: HTMLElement, testid: string) =>
  Array.from(container.querySelectorAll(`[data-testid="${testid}"]`))

afterEach(() => {
  cleanup()
  i18n.changeLanguage('en')
})

describe('TurnCard automation pill visibility without expanding (POO-496 B1)', () => {
  it('collapsed: a running automations_create shows the running pill with the task name and 正在做第一次', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(cardEl({
      activities: [automationActivity({ id: 'pa-tool-1', timestamp: 1 })],
      isStreaming: true,
      isComplete: false,
    }))
    const running = pillsOf(container, 'automation-pill-running')
    expect(running.length).toBe(1)
    expect(running[0]!.textContent).toContain('经营周报')
    expect(running[0]!.textContent).toContain('正在做第一次')
  })

  it('collapsed: the completed result flips the pill to automation-pill-done (已设好 · 下次 · 编辑), through rerenders', () => {
    i18n.changeLanguage('zh-Hans')
    const runningActivities = [automationActivity({ id: 'pa-tool-1', timestamp: 1, status: 'running' })]
    const view = render(cardEl({
      activities: runningActivities,
      isStreaming: true,
      isComplete: false,
    }))
    // First paint: running.
    expect(pillsOf(view.container, 'automation-pill-running')).toHaveLength(1)
    // The first run lands: the same tool activity completes with the result
    // payload (streaming ends — the memo must not freeze the card here).
    const completedActivities = [automationActivity({
      id: 'pa-tool-1',
      timestamp: 1,
      status: 'completed',
      content: createResultJson,
    })]
    const response = { text: '第一次周报做好了——下周一早上 9 点我自动做下一份。', isStreaming: false, messageId: 'm-1' }
    view.rerender(cardEl({
      activities: completedActivities,
      response,
      isStreaming: false,
      isComplete: true,
    }))
    const donePills = pillsOf(view.container, 'automation-pill-done')
    expect(donePills).toHaveLength(1)
    expect(donePills[0]!.textContent).toContain('经营周报')
    expect(donePills[0]!.textContent).toContain('已设好')
    expect(donePills[0]!.textContent).toContain('下次 12-28')
    expect(pillsOf(view.container, 'automation-pill-edit').map(el => el.textContent)).toEqual(['编辑'])
    expect(pillsOf(view.container, 'automation-pill-running')).toHaveLength(0)
    // Completion-state activity re-delivery (fresh array identity, same
    // content — the transcript rewrite path) must keep the done pill: the
    // memo comparator re-renders when prev.activities !== next.activities.
    view.rerender(cardEl({
      activities: [...completedActivities],
      response,
      isStreaming: false,
      isComplete: true,
    }))
    expect(pillsOf(view.container, 'automation-pill-done')).toHaveLength(1)
  })

  it('collapsed: two automation activities render two pill rows in activity order', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(cardEl({
      activities: [
        automationActivity({ id: 'pa-tool-1', timestamp: 1, toolInput: { name: '经营周报' } }),
        automationActivity({
          id: 'pa-tool-2',
          timestamp: 2,
          toolName: 'mcp__session__automations_set_enabled',
          toolInput: { name: '日报提醒' },
        }),
      ],
      isStreaming: true,
      isComplete: false,
    }))
    const running = pillsOf(container, 'automation-pill-running')
    expect(running).toHaveLength(2)
    expect(running[0]!.textContent).toContain('经营周报')
    expect(running[1]!.textContent).toContain('日报提醒')
  })

  it('expanded: each pill testid still appears exactly once (the expanded list shows generic tool rows, not a second pill)', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(cardEl({
      activities: [automationActivity({ id: 'pa-tool-1', timestamp: 1 })],
      isStreaming: true,
      isComplete: false,
      isExpanded: true,
    }))
    expect(pillsOf(container, 'automation-pill-running')).toHaveLength(1)
    // POO-504 C4-d: the expanded row speaks the user copy, never the internal
    // snake_case name.
    expect(container.textContent).toContain('设了个自动任务')
    expect(container.textContent).not.toContain('automations_create')
  })

  it('expanded + completed: the done pill appears exactly once next to the generic row', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(cardEl({
      activities: [automationActivity({
        id: 'pa-tool-1',
        timestamp: 1,
        status: 'completed',
        content: createResultJson,
      })],
      response: { text: '第一次周报做好了。', isStreaming: false, messageId: 'm-1' },
      isStreaming: false,
      isComplete: true,
      isExpanded: true,
    }))
    expect(pillsOf(container, 'automation-pill-done')).toHaveLength(1)
    expect(pillsOf(container, 'automation-pill-edit')).toHaveLength(1)
    expect(container.textContent).toContain('设了个自动任务')
  })

  // POO-504 C4-d: each automations_* tool row in the expanded 「步骤」 list
  // carries its own user-perspective copy — update reads 改了, set_enabled
  // reads the tool input (enabled: false → 暂停了, true → 恢复了).
  it('expanded rows speak the per-tool user copy (update / pause / resume) in the UI language', () => {
    i18n.changeLanguage('zh-Hans')
    const rendered: string[] = []
    const rowCopy = (activity: Partial<ActivityItem>): string => {
      const { container } = render(cardEl({
        activities: [automationActivity({ id: `pa-tool-${rendered.length}`, timestamp: 1, ...activity })],
        isStreaming: true,
        isComplete: false,
        isExpanded: true,
      }))
      rendered.push('x')
      return container.textContent ?? ''
    }
    expect(rowCopy({ toolName: 'mcp__session__automations_update', toolInput: { automationId: 'pa-1', name: '周报' } })).toContain('改了自动任务')
    expect(rowCopy({ toolName: 'automations_set_enabled', toolInput: { automationId: 'pa-1', enabled: false } })).toContain('暂停了自动任务')
    expect(rowCopy({ toolName: 'automations_set_enabled', toolInput: { automationId: 'pa-1', enabled: true } })).toContain('恢复了自动任务')
  })

  it('expanded rows keep OTHER session tools on their existing display copy (no widening)', () => {
    i18n.changeLanguage('zh-Hans')
    const { container } = render(cardEl({
      activities: [{
        id: 'lbl-tool-1',
        timestamp: 1,
        type: 'tool',
        status: 'running',
        toolName: 'mcp__session__set_session_labels',
        toolInput: { labels: ['x'] },
      } as ActivityItem],
      isStreaming: true,
      isComplete: false,
      isExpanded: true,
    }))
    expect(container.textContent).toContain(i18n.t('turnCard.setSessionLabels'))
  })
})
