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
 * POO-423 review r1 — the ResponseCard behaviour cases, each FAILING on a
 * known-bad revision and PASSING after the fix (mutation checks recorded in
 * the card). They live here because the direct real-TurnCard recipe is the
 * only harness that mounts a STREAMING ResponseCard: through the ChatDisplay
 * pipeline a streamed text delta is an isPending message, which the turn
 * builder classifies as an ACTIVITY (header preview), never as turn.response.
 * Root commits are counted with the DevTools-hook trick (react-dom dev builds
 * pass the scheduler priority, so sync-lane priority=1 commits are visible).
 * (a) a leading-edge landing on the mounted card = exactly ONE default-lane
 *     root commit (the reviewer's baseline probe P-A measured a 3-commit
 *     window, one of them the nested `priority=1 via flushSyncCallbacks`
 *     commit; this recipe observed ≥2 commits under fake timers);
 * (b) under StrictMode a leading-edge landing shows the NEW value right away —
 *     on the ResponseCard body and on the header preview (a ref-anchored
 *     render derivation loses the leading edge on the second StrictMode
 *     render pass; probe: preview stuck on the first think chunk);
 * (c) a landing in the 300–600 ms window after the previous one shows up
 *     immediately (a phantom trailing timer re-anchored the clock and delayed
 *     it by up to 300 ms);
 * (d) a trailing-window landing holds exactly ONE root commit (the annotation
 *     overlay used to force a second one with a fresh unconditional setState).
 *
 * Harness family: genui-card-reply-order.isolated.ts (real TurnCard; markdown,
 * motion and i18n mocked at their boundaries). Run per-file:
 * `bun test ./packages/ui/src/components/chat/__tests__/TurnCard.stream-markdown-preview.isolated.ts`
 */
import { afterEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

// ---------------------------------------------------------------------------
// DevTools hook — MUST be installed before react-dom initialises (the imports
// below pull it in). Same COOPERATIVE registry as the other POO-423 test
// files: listeners attach to the FIRST hook object react-dom captures. The
// PerformedWork walk below CLEARS the flag bits it reads, so two
// flag-reading files must not run in ONE process — run each file per bun
// process, as `bun test --isolate` and the documented per-file commands do.
// ---------------------------------------------------------------------------
/** PerformedWork flag — react-reconciler ReactTypeOfSideEffect, React 18. */
const PERFORMED_WORK = 1

type CommitListener = (t: number, priority: number | undefined, root: { current: unknown }) => void
interface Poo423HookShape {
  supportsFiber: boolean
  isDisabled: boolean
  renderers: Map<number, unknown>
  inject: () => number
  onCommitFiberRoot: (id: number, root: { current: unknown }, priority?: number) => void
  onPostCommitFiberRoot: () => void
  onCommitFiberUnmount: () => void
  __poo423Listeners?: Set<CommitListener>
}

const commitListeners: Set<CommitListener> = (() => {
  const w = window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__?: Poo423HookShape }
  if (!w.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
    w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      isDisabled: false,
      renderers: new Map(),
      inject: () => 1,
      onCommitFiberRoot(_id: number, root: { current: unknown }, priority?: number) {
        for (const listener of (w.__REACT_DEVTOOLS_GLOBAL_HOOK__ as Poo423HookShape).__poo423Listeners ?? []) {
          listener(performance.now(), priority, root)
        }
      },
      onPostCommitFiberRoot: () => {},
      onCommitFiberUnmount: () => {},
      __poo423Listeners: new Set(),
    }
  }
  const hook = w.__REACT_DEVTOOLS_GLOBAL_HOOK__ as Poo423HookShape
  hook.__poo423Listeners ??= new Set()
  return hook.__poo423Listeners
})()

interface CommitRecord {
  t: number
  /** 1 = sync-lane flush (ImmediateSchedulerPriority), 3 = default lane. */
  priority: number | undefined
  /** Components that ACTUALLY re-rendered: fibers with flags & PerformedWork,
   * read while walking the committed tree and then CLEARED (the bit survives
   * the commit and the tree double-buffers — clearing after the read, what
   * React DevTools does, makes the set mean "re-rendered since the previous
   * commit"). */
  performed: Set<string>
}

const commitRecords: CommitRecord[] = []
commitListeners.add((t, priority, root) => {
  const performed = new Set<string>()
  const seen = new Set<unknown>()
  const stack: unknown[] = [root.current]
  let n = 0
  while (stack.length && n < 80000) {
    const f = stack.pop() as Record<string, unknown>
    n++
    if (!f || seen.has(f)) continue
    seen.add(f)
    if (f.child) stack.push(f.child)
    if (f.sibling) stack.push(f.sibling)
    if (typeof f.flags === 'number' && (f.flags & PERFORMED_WORK) !== 0) {
      const type = f.type
      if (typeof type === 'function') {
        const fnType = type as { displayName?: string; name?: string }
        performed.add(fnType.displayName || fnType.name || 'anonymous')
      } else if (typeof type === 'string') {
        performed.add(type)
      }
      ;(f as { flags: number }).flags = f.flags & ~PERFORMED_WORK
    }
  }
  commitRecords.push({ t, priority, performed })
})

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
  strictMode?: boolean
}) => {
  const card = h(TurnCard, {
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
  } as never)
  const wrapped = h(I18nextProvider as unknown as (props: { i18n: unknown; children?: React.ReactNode }) => React.ReactElement,
    { i18n: i18next },
    props.strictMode ? h(React.StrictMode, null, card) : card,
  )
  return render(
    h(PlatformProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement, null, wrapped),
  )
}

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

// =============================================================================
// POO-423 review r1 — ResponseCard landing behaviour on the REAL TurnCard.
// Each case FAILS on a known-bad revision (recorded via the card's mutation
// checks) and PASSES after the fix. All clocks are faked and driven with
// advanceTimersByTime, so window boundaries are exact — no wall-clock races.
// =============================================================================

/** A ≥60-word streamed answer: past the 500 ms response buffer the word count
 * alone keeps shouldShowContent open (HIGH_WORD_COUNT, no structure needed),
 * so the ResponseCard stays mounted for every later landing. */
const PRIME_TEXT = Array.from({ length: 66 }, (_, i) => `word${i}`).join(' ')

/** The streaming body leaf (ShallowMemoMarkdown children = displayedText).
 * The turn-header PREVIEW span is a different consumer with its own 500 ms
 * throttle — assertions below must read the BODY leaf, or a passing check
 * could be the preview's advance rather than the ResponseCard derivation. */
const bodyLeafText = () => document.querySelector('[data-testid="mock-memo-markdown"]')?.textContent ?? ''

describe('POO-423 review r1 — ResponseCard landing behaviour (real TurnCard)', () => {
  /** Build the wrapped TurnCard element for mount() and rerender(). */
  const buildCard = (options: {
    activities: ActivityItem[]
    response?: { text: string; isStreaming: boolean; streamStartTime?: number; messageId?: string } | null
    isStreaming: boolean
    isComplete: boolean
    strictMode?: boolean
  }) => {
    const card = h(TurnCard, {
      sessionId: SESSION,
      turnId: 'turn-review-r1',
      activities: options.activities,
      ...(options.response ? { response: options.response } : {}),
      isStreaming: options.isStreaming,
      isComplete: options.isComplete,
      onOpenFile,
      onOpenUrl,
      onOpenSourceUrl,
      animateResponse: false,
    } as never)
    const wrapped = h(I18nextProvider as unknown as (props: { i18n: unknown; children?: React.ReactNode }) => React.ReactElement,
      { i18n: i18next },
      options.strictMode ? h(React.StrictMode, null, card) : card,
    )
    return h(PlatformProvider as unknown as (props: { children?: React.ReactNode }) => React.ReactElement, null, wrapped)
  }

  /** Mount a streaming ≥60-word response and get the ResponseCard MOUNTED:
   * advance past the 500 ms response buffer (the faked Date.now), then
   * rerender with a fresh response object so isBuffering recomputes and the
   * card mounts with displayedText initialised to that text (its throttle
   * anchor starts at this rerender's virtual time). */
  async function mountMountedCard(strictMode = false) {
    const streamStart = Date.now()
    const activities = [activity({ id: 'tool-1', toolName: 'Read' })]
    const responseAt = (text: string) => ({ text, isStreaming: true, streamStartTime: streamStart, messageId: 'm-1' })
    let view: ReturnType<typeof render>
    await act(async () => {
      view = mount({ activities, response: responseAt(PRIME_TEXT), isStreaming: true, isComplete: false, strictMode })
    })
    await act(async () => { jest.advanceTimersByTime(600) })
    await act(async () => {
      view!.rerender(buildCard({ activities, response: responseAt(PRIME_TEXT), isStreaming: true, isComplete: false, strictMode }))
    })
    return { view: view!, responseAt, activities }
  }

  // ---------------------------------------------------------------------------
  // (a) A leading-edge landing on the MOUNTED ResponseCard. The reviewer's
  // baseline probe measured a 3-commit landing window, one commit the nested
  // sync-lane `priority=1 via flushSyncCallbacks` commit. The render-phase
  // derivation must keep the window at exactly ONE default-lane commit.
  // ---------------------------------------------------------------------------
  it('(a) a leading-edge landing on the mounted card = exactly 1 default-lane root commit (no nested sync flush)', async () => {
    jest.useFakeTimers()
    try {
      const { view, responseAt, activities } = await mountMountedCard()
      // ≥300 ms past the card's mount anchor → a leading edge for the card.
      await act(async () => { jest.advanceTimersByTime(350) })

      const baseline = commitRecords.length
      await act(async () => {
        view.rerender(buildCard({ activities, response: responseAt(`${PRIME_TEXT} leadOne`), isStreaming: true, isComplete: false }))
      })
      // Let the landing window CLOSE before counting: any effect-applied or
      // nested follow-up commit of a bad revision lands inside it.
      await act(async () => { jest.advanceTimersByTime(60) })
      const windowCommits = commitRecords.slice(baseline)

      // The effect-applied landing produced 3 commits (probe P-A), one of
      // them the nested sync-lane flush — both signatures must be gone.
      expect(windowCommits).toHaveLength(1)
      expect(windowCommits[0].priority).toBe(3)
      expect(windowCommits.some((commit) => commit.priority === 1)).toBe(false)
      expect(windowCommits.some((commit) => commit.priority === undefined)).toBe(false)
      // The leading text actually displayed, in that same commit.
      expect(bodyLeafText()).toContain('leadOne')
    } finally {
      jest.useRealTimers()
    }
  })

  // ---------------------------------------------------------------------------
  // (b) StrictMode variant. StrictMode double-invokes the render; hook state
  // is re-cloned from the last commit for the second pass while refs mutated
  // by the first pass KEEP the mutated value. A ref-anchored derivation
  // therefore skipped the setState on the second pass and the leading edge
  // was lost (probe: preview stuck on the first think chunk). Comparing
  // committed STATE keeps both passes applying the same update.
  // ---------------------------------------------------------------------------
  it('(b) under StrictMode a leading-edge landing shows the NEW value immediately (body + preview)', async () => {
    jest.useFakeTimers()
    try {
      // Body: the mounted streaming ResponseCard.
      const { view, responseAt, activities } = await mountMountedCard(true)
      await act(async () => { jest.advanceTimersByTime(350) })
      await act(async () => {
        view.rerender(buildCard({ activities, response: responseAt(`${PRIME_TEXT} strictLead`), isStreaming: true, isComplete: false, strictMode: true }))
      })
      // The second StrictMode render pass must not lose this leading edge.
      expect(bodyLeafText()).toContain('strictLead')

      // Preview: the useThrottledValue consumer (streaming without a
      // response — getPreviewText shows the latest intermediate content).
      // Its interval is 500 ms, so the landing below is a leading edge for it.
      let previewView: ReturnType<typeof render>
      await act(async () => {
        previewView = mount({
          activities: [
            activity({ id: 'tool-1', toolName: 'Read' }),
            activity({ id: 'think-1', type: 'intermediate', content: 'think 0', timestamp: 2 }),
          ],
          response: null,
          isStreaming: true,
          isComplete: false,
          strictMode: true,
        })
      })
      await act(async () => { jest.advanceTimersByTime(500) })
      await act(async () => {
        previewView!.rerender(buildCard({
          activities: [
            activity({ id: 'tool-1', toolName: 'Read' }),
            activity({ id: 'think-1', type: 'intermediate', content: 'think 1', timestamp: 2 }),
          ],
          response: null,
          isStreaming: true,
          isComplete: false,
          strictMode: true,
        }))
      })
      expect(previewTextOf(previewView!.container)).toBe('think 1')
    } finally {
      jest.useRealTimers()
    }
  })

  // ---------------------------------------------------------------------------
  // (c) F2 — pause-resume cadence. L2 lands on a leading edge, then L3 in the
  // 300–600 ms window after L2: L3 must show IMMEDIATELY. A phantom trailing
  // timer (armed although L2 was already displayed) fired at L2+300,
  // re-anchored the clock, and pushed L3's display up to 300 ms late.
  // ---------------------------------------------------------------------------
  it('(c) a landing in the 300–600 ms window shows immediately, not up to 300 ms late', async () => {
    jest.useFakeTimers()
    try {
      const { view, responseAt, activities } = await mountMountedCard()
      // L2: leading edge (>300 ms since the mount anchor).
      await act(async () => { jest.advanceTimersByTime(300) })
      await act(async () => {
        view.rerender(buildCard({ activities, response: responseAt(`${PRIME_TEXT} pauseL2`), isStreaming: true, isComplete: false }))
      })
      expect(bodyLeafText()).toContain('pauseL2')

      // L3: 350 ms after L2 — still inside the 300–600 window, i.e. itself a
      // leading edge. It must display in the SAME commit that carries it.
      await act(async () => { jest.advanceTimersByTime(350) })
      await act(async () => {
        view.rerender(buildCard({ activities, response: responseAt(`${PRIME_TEXT} pauseL2 resumeL3`), isStreaming: true, isComplete: false }))
      })
      expect(bodyLeafText()).toContain('resumeL3')
    } finally {
      jest.useRealTimers()
    }
  })

  // ---------------------------------------------------------------------------
  // (d) F3 — a trailing-window landing holds exactly ONE root commit. The
  // annotation overlay effect re-runs per landing (deps include
  // text/displayedText) and used to set a FRESH {rects, chips} object
  // unconditionally — a second root commit right after the landing's own
  // even though the geometry was unchanged.
  // ---------------------------------------------------------------------------
  it('(d) one trailing-window landing = exactly 1 root commit; the trailing timer still lands it', async () => {
    jest.useFakeTimers()
    try {
      const { view, responseAt, activities } = await mountMountedCard()
      // L2 lands on a leading edge and re-anchors the card's throttle clock.
      await act(async () => { jest.advanceTimersByTime(300) })
      await act(async () => {
        view.rerender(buildCard({ activities, response: responseAt(`${PRIME_TEXT} trailL2`), isStreaming: true, isComplete: false }))
      })
      expect(bodyLeafText()).toContain('trailL2')

      // L3 lands only 150 ms after L2 — inside the trailing window, so the
      // derivation does NOT display it. The landing window (before the card's
      // own trailing timer fires at L2+300) must hold exactly ONE root commit.
      await act(async () => { jest.advanceTimersByTime(150) })
      const baseline = commitRecords.length
      await act(async () => {
        view.rerender(buildCard({ activities, response: responseAt(`${PRIME_TEXT} trailL2 trailL3`), isStreaming: true, isComplete: false }))
      })
      await act(async () => { jest.advanceTimersByTime(50) })
      const windowCommits = commitRecords.slice(baseline)
      expect(windowCommits).toHaveLength(1)
      expect(windowCommits[0].priority).toBe(3)

      // The card's own trailing timer still lands L3 (≤300 ms cadence kept).
      await act(async () => { jest.advanceTimersByTime(250) })
      expect(bodyLeafText()).toContain('trailL3')
    } finally {
      jest.useRealTimers()
    }
  })
})
