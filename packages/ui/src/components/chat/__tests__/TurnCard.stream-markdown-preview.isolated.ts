/**
 * POO-421 B3 + B4 (rules 08, 09) — the streaming ResponseCard on the REAL
 * TurnCard:
 *
 * B3: the streaming branch renders the throttled displayedText through the
 * shallow-memoized Markdown, so the markdown PARSE count across a delta storm
 * equals the number of DISTINCT displayed texts (one parse per throttle
 * advance) — not the number of renders.
 *
 * B4: the turn-header preview text changes at most once per 500 ms while the
 * turn streams (leading edge, single trailing update), and the moment
 * streaming ends the final text shows immediately.
 *
 * Harness family: genui-card-reply-order.isolated.ts (real TurnCard; markdown,
 * motion and i18n mocked at their boundaries). Run per-file:
 * `bun test ./packages/ui/src/components/chat/__tests__/TurnCard.stream-markdown-preview.isolated.ts`
 */
import { afterEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

const React = await import('react')
const { createElement: h } = React
const { render, cleanup, act } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const i18next = (await import('i18next')).default
if (!i18next.isInitialized) await i18next.init({ lng: 'en', resources: {} })

// --- The counting markdown leaves -------------------------------------------
// The STREAMING branch parses through the shallow-memoized leaf (B3); the
// completed branch keeps the plain Markdown (untouched by rule 08). Separate
// recorders so the assertions target the streaming parses only.
const memoParsedTexts: string[] = []
const plainParsedTexts: string[] = []
const MemoCountingLeaf = ({ children }: { children?: React.ReactNode }) => {
  memoParsedTexts.push(typeof children === 'string' ? children : String(children ?? ''))
  return h('div', { 'data-testid': 'mock-memo-markdown' }, children)
}
const PlainCountingLeaf = ({ children }: { children?: React.ReactNode }) => {
  plainParsedTexts.push(typeof children === 'string' ? children : String(children ?? ''))
  return h('div', { 'data-testid': 'mock-markdown' }, children)
}
// The specifier must RESOLVE to the same module TurnCard imports ('../markdown'
// relative to packages/ui/src/components/chat/ → packages/ui/src/components/
// markdown/index.ts) — bun matches mock.module by resolved path.
mock.module('../../markdown/index.ts', () => ({
  Markdown: PlainCountingLeaf,
  ShallowMemoMarkdown: React.memo(MemoCountingLeaf),
  StreamingMarkdown: MemoCountingLeaf,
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
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

const { TurnCard } = await import('../TurnCard')
const { PlatformProvider } = await import('../../../context/PlatformContext')

import type { ActivityItem } from '../TurnCard'

const SESSION = 'sess-stream-md'

// Stable callbacks: the memo's shallow comparison only helps when the props
// the card hands down keep their identities (rule 08).
const onOpenFile = () => {}
const onOpenUrl = () => {}
const onOpenSourceUrl = () => {}

function activity(partial: Partial<ActivityItem> & { id: string }): ActivityItem {
  return {
    type: 'tool',
    status: 'completed',
    timestamp: 1,
    ...partial,
  } as ActivityItem
}

const mount = (props: {
  activities: ActivityItem[]
  response?: { text: string; isStreaming: boolean; streamStartTime?: number; messageId?: string } | null
  isStreaming: boolean
  isComplete: boolean
}) => render(
  h(PlatformProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement, null,
    h(I18nextProvider as unknown as (props: { i18n: unknown; children?: React.ReactNode }) => React.ReactElement,
      { i18n: i18next },
      h(TurnCard, {
        sessionId: SESSION,
        turnId: 'turn-stream',
        activities: props.activities,
        ...(props.response ? { response: props.response } : {}),
        isStreaming: props.isStreaming,
        isComplete: props.isComplete,
        onOpenFile,
        onOpenUrl,
        onOpenSourceUrl,
        animateResponse: false,
      } as never),
    ),
  ),
)

// Both tests below run on bun's fake timers (jest.useFakeTimers, the
// useProjectFacts harness recipe): they fake Date.now AND performance.now
// (the clocks the 300 ms content throttle, the 500 ms response buffer and
// useThrottledValue read), so every window boundary is driven
// deterministically via jest.advanceTimersByTime instead of real sleeps with
// wall-clock tolerances.

/** The turn-header preview span (the crossfade motion.span's text). */
const previewTextOf = (container: HTMLElement): string | null => {
  const span = container.querySelector('span[class*="inset-0"]')
  return span ? span.textContent : null
}

afterEach(() => {
  cleanup()
  memoParsedTexts.length = 0
  plainParsedTexts.length = 0
})

describe('POO-421 B3 — the streaming body parses once per DISTINCT displayed text', () => {
  it('200 increments, 300 ms display throttle: parse count == distinct displayed texts, far below 200', async () => {
    jest.useFakeTimers()
    try {
      const streamStartTime = Date.now()
      let text = 'Answer with a fenced block:\n\n```js\n'
      // One completed activity so the header preview line exists (irrelevant
      // here — the assertions target the markdown leaf below it).
      const activities = [activity({ id: 'tool-1', toolName: 'Read' })]

      let view: ReturnType<typeof render>
      await act(async () => {
        view = mount({
          activities,
          response: { text, isStreaming: true, streamStartTime, messageId: 'm-1' },
          isStreaming: true,
          isComplete: false,
        })
      })
      const mountedView = view!

      // Drive 200 increments on the FAKED clock: a 5 ms chunk cadence keeps
      // every trailing throttle timer pending inside the 300 ms window, and a
      // 360 ms advance every 60 chunks deterministically fires it (one
      // distinct displayed text per window). Snapshot the DISPLAYED text from
      // the DOM at every rerender — the parse count must equal the number of
      // DISTINCT displayed texts (PERF2B-06).
      const displayedSnapshots = new Set<string>()
      const memoLeafText = () =>
        mountedView.container.querySelector('[data-testid="mock-memo-markdown"]')?.textContent
      for (let index = 1; index <= 200; index++) {
        text += `word${index} `
        if (index === 20) text += '```\n\nSummary so far:\n\n'
        const nextResponse = { text, isStreaming: true, streamStartTime, messageId: 'm-1' }
        await act(async () => {
          mountedView.rerender(h(TurnCard, {
            sessionId: SESSION,
            turnId: 'turn-stream',
            activities: [activity({ id: 'tool-1', toolName: 'Read' })],
            response: nextResponse,
            isStreaming: true,
            isComplete: false,
            onOpenFile,
            onOpenUrl,
            onOpenSourceUrl,
            animateResponse: false,
          } as never))
        })
        const shown = memoLeafText()
        if (shown !== null && shown !== undefined) displayedSnapshots.add(shown)
        await act(async () => {
          jest.advanceTimersByTime(index % 60 === 0 ? 360 : 5)
        })
        // Settle AND sample after the advance: a 360 ms step overshoots the
        // 300 ms trigger, so a trailing timer that fires mid-step lands a
        // displayed text which the NEXT chunk's throttle check (>= 300 ms
        // since the fire) immediately overwrites — without sampling here that
        // text would be parsed but never observed, and the parse ==
        // distinct-displayed equality below would break.
        const settled = memoLeafText()
        if (settled !== null && settled !== undefined) displayedSnapshots.add(settled)
      }

      // Flush any trailing throttle timer deterministically (no wall-clock
      // racing), then sample the DOM once more before the stream ends.
      await act(async () => { jest.advanceTimersByTime(1000) })
      const finalShown = memoLeafText()
      if (finalShown !== null && finalShown !== undefined) displayedSnapshots.add(finalShown)

      // THE CONTRACT (rule 08 / PERF2B-06): the body re-parsed exactly once
      // per DISTINCT displayed text — not once per render. Every throttle
      // apply (leading edge at a rerender, trailing timer inside an advance,
      // final flush) changes the value, so each parse lands in a distinct
      // displayed text; sampling right after every rerender AND every timer
      // advance observes each of them, so the two counts must be EQUAL.
      expect(memoParsedTexts.length).toBe(displayedSnapshots.size)
      expect(new Set(memoParsedTexts).size).toBe(memoParsedTexts.length)
      for (const shown of displayedSnapshots) {
        expect(memoParsedTexts).toContain(shown)
        expect(memoParsedTexts.filter(parsed => parsed === shown)).toHaveLength(1)
      }
      // The memo really engaged: ~200 renders produced only a handful of
      // parses (first mount + one per opened 300 ms window + the final flush),
      // and the sampling actually observed several distinct texts.
      expect(memoParsedTexts.length).toBeGreaterThanOrEqual(2)
      expect(memoParsedTexts.length).toBeLessThanOrEqual(20)
      expect(displayedSnapshots.size).toBeGreaterThanOrEqual(4)

      // Streaming ends: the throttle flushes the FINAL text immediately, and
      // the completed branch (plain Markdown, untouched by rule 08) renders it.
      await act(async () => {
        mountedView.rerender(h(TurnCard, {
          sessionId: SESSION,
          turnId: 'turn-stream',
          activities: [activity({ id: 'tool-1', toolName: 'Read' })],
          response: { text, isStreaming: false, streamStartTime, messageId: 'm-1' },
          isStreaming: false,
          isComplete: true,
          onOpenFile,
          onOpenUrl,
          onOpenSourceUrl,
          animateResponse: false,
        } as never))
      })
      expect(plainParsedTexts[plainParsedTexts.length - 1]).toBe(text)
      expect(mountedView.container.textContent).toContain('word200')
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('POO-421 B4 — the turn-header preview text is throttled while streaming', () => {
  it('preview changes are >= 500 ms apart while streaming (<= 2 per second); the final text shows immediately when streaming ends', async () => {
    jest.useFakeTimers()
    try {
      // Streaming WITHOUT a response: getPreviewText shows the latest
      // intermediate content, which changes on every chunk — the case rule 09
      // targets (with a live response the preview is the static 「正在回复」
      // label).
      const tool = activity({ id: 'tool-1', toolName: 'Read' })
      let intermediateContent = 'thinking chunk 0'
      const activities = (content: string): ActivityItem[] => [
        tool,
        activity({ id: 'think-1', type: 'intermediate', content, timestamp: 2 }),
      ]

      let view: ReturnType<typeof render>
      await act(async () => {
        view = mount({
          activities: activities(intermediateContent),
          response: null,
          isStreaming: true,
          isComplete: false,
        })
      })
      const mountedView = view!

      // The leading edge applied the first content immediately.
      expect(previewTextOf(mountedView.container)).toBe(intermediateContent)

      // Stream chunks rapidly over ~1.6 s of VIRTUAL time (15 ms per chunk;
      // the throttle clock performance.now is faked too), recording the
      // preview text at each rerender with the virtual time it was observed.
      const observed: Array<{ at: number; text: string }> = []
      let virtualMs = 0
      for (let index = 0; index < 107; index++) {
        intermediateContent = `thinking chunk ${observed.length}-${virtualMs}`
        await act(async () => {
          mountedView.rerender(h(TurnCard, {
            sessionId: SESSION,
            turnId: 'turn-stream',
            activities: activities(intermediateContent),
            isStreaming: true,
            isComplete: false,
            onOpenFile,
            onOpenUrl,
            onOpenSourceUrl,
            animateResponse: false,
          } as never))
        })
        observed.push({ at: virtualMs, text: previewTextOf(mountedView.container) ?? '' })
        await act(async () => {
          jest.advanceTimersByTime(15)
          virtualMs += 15
        })
      }

      // Collapse to the SEQUENCE OF CHANGES (consecutive distinct values).
      const changes: Array<{ at: number; text: string }> = []
      for (const entry of observed) {
        if (changes.length === 0 || changes[changes.length - 1].text !== entry.text) {
          changes.push(entry)
        }
      }
      // Every change stayed at least one throttle interval apart (rule 09:
      // at most one change per 500 ms — on the faked clock a trailing change
      // fires EXACTLY at the interval; 480 only tolerates the observation
      // lagging the apply by at most one 15 ms sampling step).
      for (let index = 1; index < changes.length; index++) {
        expect(changes[index].at - changes[index - 1].at).toBeGreaterThanOrEqual(480)
      }
      // Over the whole streaming window that is at most ~2 changes per second.
      const windowMs = observed[observed.length - 1].at - observed[0].at
      expect((changes.length - 1) / (windowMs / 1000)).toBeLessThanOrEqual(2.2)
      // The storm actually exercised the throttle: chunks changed far more
      // often than the preview did.
      expect(observed.length).toBeGreaterThan(changes.length)
      expect(changes.length).toBeGreaterThanOrEqual(2)

      // Streaming ends: the FINAL preview text shows IMMEDIATELY — it does
      // not wait for a trailing timer. (This harness cannot distinguish
      // useLayoutEffect from useEffect: exiting act flushes passive effects
      // too, so no before-paint claim is being made here.)
      await act(async () => {
        mountedView.rerender(h(TurnCard, {
          sessionId: SESSION,
          turnId: 'turn-stream',
          activities: activities(intermediateContent),
          isStreaming: false,
          isComplete: true,
          onOpenFile,
          onOpenUrl,
          onOpenSourceUrl,
          animateResponse: false,
        } as never))
      })
      expect(previewTextOf(mountedView.container)).toBe('turnCard.stepsCompleted')
    } finally {
      jest.useRealTimers()
    }
  })
})
