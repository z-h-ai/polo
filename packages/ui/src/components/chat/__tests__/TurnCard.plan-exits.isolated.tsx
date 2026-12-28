/**
 * POO-567 (Q4-A/Q5-B/Q6-A/Q9-A) — the plan card's exits and approved head on
 * the REAL TurnCard:
 *
 * - 待审批 (no planReviewState): footer right = the green 「接受计划」
 *   trigger (its 接受并压缩 dropdown stays, Q9-A) + outlined 「要改」 +
 *   text 「不做了」; the clicks fire onRevisePlan / onDiscardPlan with the
 *   activity's planPath + messageId.
 * - accepted (Q6-A): the header flips to the plan.approvedHeader status
 *   line and the exits disappear; the body stays mounted.
 * - superseded/discarded: historical card — no exits, plain 计划 head.
 *
 * Harness family: TurnCard.quiet-paper-face.isolated.ts (real TurnCard;
 * markdown / motion / react-i18next / pdfjs mocked at the module edge; the
 * t-mock returns the KEY so assertions read as stable key names).
 * Run per-file: `bun test --isolate ./packages/ui/src/components/chat/__tests__/TurnCard.plan-exits.isolated.tsx`
 */
import { describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { createElement: h } = React
const { render, cleanup, fireEvent, waitFor } = await import('@testing-library/react')

const MockMarkdown = ({ children }: { children?: React.ReactNode }) =>
  h('div', { 'data-testid': 'mock-markdown' }, children)
mock.module('../../markdown/index.ts', () => ({
  Markdown: MockMarkdown,
  ShallowMemoMarkdown: React.memo(MockMarkdown),
  StreamingMarkdown: MockMarkdown,
  CollapsibleMarkdownProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
const MOTION_ONLY_PROPS = ['initial', 'animate', 'exit', 'transition', 'variants', 'whileHover', 'whileTap', 'whileFocus', 'whileDrag', 'whileInView', 'layout', 'layoutId']
const stripMotionProps = (props: Record<string, unknown>) => {
  const rest = { ...props }
  for (const key of MOTION_ONLY_PROPS) delete rest[key]
  return rest
}
mock.module('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children,
  motion: {
    div: React.forwardRef(({ children, ...props }: any, ref: any) =>
      h('div', { ...stripMotionProps(props), ref }, children)),
    span: ({ children, ...props }: any) => h('span', stripMotionProps(props), children),
  },
  easeIn: (t: number) => t,
  easeOut: (t: number) => t,
  easeInOut: (t: number) => t,
  mix: (a: number, _b: number, t: number) => a + (0 - a) * t,
  wrap: (min: number, max: number, v: number) => v,
  animate: () => ({ stop: () => {} }),
  useMotionValue: (initial: number) => ({ get: () => initial, set: () => {}, on: () => () => {} }),
  useTransform: () => ({ get: () => 0, set: () => {}, on: () => () => {} }),
}))
mock.module('react-i18next', () => ({
  // Interpolate the single {{mode}} param the approved header uses; every
  // other key resolves to itself so assertions read as stable key names.
  useTranslation: () => ({
    t: (key: string, opts?: { mode?: string }) => (opts?.mode !== undefined ? `${key}:${opts.mode}` : key),
    i18n: { language: 'en' },
  }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

const { TurnCard } = await import('../TurnCard')
type ActivityItem = import('../TurnCard').ActivityItem
const { PlatformProvider } = await import('../../../context/PlatformContext')

function planActivity(overrides: Partial<ActivityItem> = {}): ActivityItem {
  return {
    id: 'plan-1',
    type: 'plan',
    status: 'completed',
    content: '# Plan\n\nStep one.',
    messageId: 'plan-1',
    planPath: '/plans/plan-1.md',
    displayName: 'Plan',
    timestamp: 1700000000000,
    ...overrides,
  } as ActivityItem
}

function mountCard(activity: ActivityItem, handlers: {
  onAcceptPlan?: () => void
  onAcceptPlanWithCompact?: () => void
  onRevisePlan?: (planPath: string | undefined, messageId?: string) => void
  onDiscardPlan?: (planPath: string | undefined, messageId?: string) => void
  planApprovedBaseMode?: 'ask' | 'allow-all'
}) {
  return render(
    h(PlatformProvider, null,
      h(TurnCard, {
        sessionId: 'sess-plan-exits',
        turnId: 'turn-plan-exits',
        activities: [activity],
        isStreaming: false,
        isComplete: true,
        isExpanded: true,
        onExpandedChange: () => {},
        isLastResponse: true,
        compactMode: false,
        ...handlers,
      }),
    ),
  )
}

const acceptTrigger = () =>
  Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('plan.acceptPlan'))
const reviseButton = () => document.querySelector('[data-testid="plan-card-revise"]')
const discardButton = () => document.querySelector('[data-testid="plan-card-discard"]')

describe('TurnCard 计划卡三出口与批准头（POO-567）', () => {
  it('待审批：接受计划主按钮＋要改＋不做了同时可见（Q4-A 主次三出口）', () => {
    const onAcceptPlan = jest.fn()
    const onAcceptPlanWithCompact = jest.fn()
    const onRevisePlan = jest.fn()
    const onDiscardPlan = jest.fn()
    mountCard(planActivity(), { onAcceptPlan, onAcceptPlanWithCompact, onRevisePlan, onDiscardPlan })

    expect(acceptTrigger()).not.toBeNull()
    expect(reviseButton()).not.toBeNull()
    expect(discardButton()).not.toBeNull()
    // Header still reads the plain 计划 head.
    expect(document.body.textContent).toContain('overlay.plan')
    expect(document.body.textContent).not.toContain('plan.approvedHeader')
  })

  it('要改带 planPath + messageId，接受走 accept 回调（Q5-B / Q9-A）', async () => {
    const onAcceptPlan = jest.fn()
    const onAcceptPlanWithCompact = jest.fn()
    const onRevisePlan = jest.fn()
    const onDiscardPlan = jest.fn()
    mountCard(planActivity(), { onAcceptPlan, onAcceptPlanWithCompact, onRevisePlan, onDiscardPlan })

    fireEvent.click(reviseButton()!)
    expect(onRevisePlan).toHaveBeenCalledWith('/plans/plan-1.md', 'plan-1')
    expect(onDiscardPlan).not.toHaveBeenCalled()

    fireEvent.click(discardButton()!)
    expect(onDiscardPlan).toHaveBeenCalledWith('/plans/plan-1.md', 'plan-1')

    // Q9-A: the「接受计划」trigger stays as the dropdown (its 接受并压缩
    // second item is the dropdown's own contract, unchanged by this card;
    // Radix DropdownMenu does not open under happy-dom, so the trigger's
    // PRESENCE is the asserted surface here).
    expect(acceptTrigger()).not.toBeNull()
  })

  it('已批准：卡头翻「已批准 · 按<原档>执行」，出口消失，正文保留（Q6-A）', () => {
    const onAcceptPlan = jest.fn()
    mountCard(planActivity({ planReviewState: 'accepted' }), { onAcceptPlan, planApprovedBaseMode: 'ask' })

    expect(document.body.textContent).toContain('plan.approvedHeader')
    // The base mode label is interpolated into the status line (t mock:
    // `key:mode`).
    expect(document.body.textContent).toContain('plan.approvedHeader:mode.ask')
    expect(acceptTrigger()).toBeUndefined()
    expect(reviseButton()).toBeNull()
    expect(discardButton()).toBeNull()
    // The body stays readable.
    expect(document.body.textContent).toContain('Step one.')
  })

  it('superseded / discarded：历史卡无出口，卡头保持「计划」', () => {
    const onAcceptPlan = jest.fn()
    const onRevisePlan = jest.fn()
    mountCard(planActivity({ planReviewState: 'superseded' }), { onAcceptPlan, onRevisePlan })
    expect(acceptTrigger()).toBeUndefined()
    expect(reviseButton()).toBeNull()
    expect(document.body.textContent).toContain('overlay.plan')

    cleanup()
    mountCard(planActivity({ planReviewState: 'discarded' }), { onAcceptPlan, onRevisePlan })
    expect(acceptTrigger()).toBeUndefined()
    expect(document.body.textContent).toContain('overlay.plan')
  })
})
