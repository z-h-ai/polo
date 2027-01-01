/**
 * POO-423 — isolated commit-count reproduction on the REAL ChatDisplay +
 * REAL memoized TurnCard (stream-render-count recipe) driven through the
 * REAL text-commit pipeline: useTextDeltaCoalescer → routeAgentEvent →
 * useEventProcessor → updateSessionAtom write, with jotai's Provider at the
 * root. Root commits are counted with the DevTools-hook trick the real-client
 * probe uses; react-dom dev builds pass the scheduler priority so sync vs
 * default lanes are visible.
 *
 * The card POO-423 rule 03 assertion lives here: ONE simulated text landing →
 * exactly ONE root commit; App-level components are not in the PerformedWork
 * set of the landing's commits.
 *
 * Review r1 rework: the rule-03 "did NOT re-render" assertion is now measured
 * with fiber.flags & PerformedWork read off the COMMITTED trees (cleared after
 * each read) instead of the confounded «fresh fiber set» method — and the
 * harness documents its scope: streamed text deltas create isPending messages,
 * which the turn builder classifies as ACTIVITIES (the header preview), so
 * this pipeline never mounts a ResponseCard. The ResponseCard behaviour cases
 * of review r1 (commit window, StrictMode, pause-resume cadence, overlay
 * commit) live on the direct real-TurnCard recipe in
 * packages/ui/src/components/chat/__tests__/TurnCard.stream-markdown-preview.isolated.ts.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/event-processor/__tests__/text-landing-commit-scope-chatdisplay.isolated.ts`
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'

if (typeof window === 'undefined') GlobalRegistrator.register()

/** PerformedWork flag — react-reconciler ReactTypeOfSideEffect, React 18. */
const PERFORMED_WORK = 1

// ---------------------------------------------------------------------------
// DevTools hook — MUST be installed before react-dom initialises. react-dom
// captures the hook object at its FIRST inject, so the install is a
// COOPERATIVE registry: same-process POO-423 test files attach listeners to
// the SAME hook instead of replacing it. NOTE: the PerformedWork walk below
// CLEARS the flag bits it reads, so two flag-reading files must not run in
// ONE process (the first listener's clear would empty the second's set) —
// run each file per bun process, as `bun test --isolate` and the documented
// per-file commands already do.
// ---------------------------------------------------------------------------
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
  /** Names of components that ACTUALLY re-rendered in this commit: fibers
   * with `flags & PerformedWork`, read while walking the committed tree and
   * then CLEARED. The bit persists on a fiber after its commit (and the
   * committed tree double-buffers), so clearing after the read — what React
   * DevTools does — is what makes the set mean "re-rendered since the
   * previous commit". This replaces the earlier «fresh fiber set» method,
   * which was confounded by exactly that double buffering. */
  performed: Set<string>
  /** Harness render-body counts since the previous commit. */
  renders?: Record<string, number>
}

const commits: CommitRecord[] = []
// Snapshot of the render counters, taken synchronously inside each commit
// callback — tells which harness components' render bodies ran in the window
// ending at this commit.
let renderCountsSnapshot: Record<string, number> = {}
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
      // Clear the bit after reading: it survives the commit on the fiber, so
      // an uncleared bit would keep reporting stale work on later walks.
      ;(f as { flags: number }).flags = f.flags & ~PERFORMED_WORK
    }
  }
  commits.push({ t, priority, performed, renders: { ...renderCountsSnapshot } })
  renderCountsSnapshot = {}
})

const noop = () => {}
globalThis.ResizeObserver = class ResizeObserverStub {
  observe() {} unobserve() {} disconnect() {}
} as unknown as typeof ResizeObserver
window.electronAPI = {
  getSendMessageKey: async () => 'enter',
  readPreferences: async () => ({ content: '{}' }),
} as unknown as typeof window.electronAPI

// --- TurnCard boundaries (same recipe as stream-render-count) ---------------
const CountingMarkdown = ({ children }: { children?: React.ReactNode }) =>
  h('div', { 'data-testid': 'mock-markdown' }, children)
mock.module('../../../../../../packages/ui/src/components/markdown/index.ts', () => ({
  Markdown: CountingMarkdown,
  ShallowMemoMarkdown: CountingMarkdown,
  StreamingMarkdown: CountingMarkdown,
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
    div: React.forwardRef(({ children, ...props }: any, ref: any) => h('div', { ...stripMotionProps(props), ref }, children)),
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
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

// --- ChatDisplay boundaries -------------------------------------------------
mock.module('@/lib/perf', () => ({
  rendererPerf: { startSessionSwitch: () => {}, markSessionSwitch: () => {}, endSessionSwitch: () => {} },
}))
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: true, onCreateSession: async () => { throw new Error('not used') } }) }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: noop }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], killTask: noop }) }))
const stableExpandedTurns = new Set<string>()
const stableExpandedActivityGroups: Record<string, unknown> = {}
mock.module('@/hooks/useTurnCardExpansion', () => ({
  useTurnCardExpansion: () => ({ expandedTurns: stableExpandedTurns, toggleTurn: noop, expandedActivityGroups: stableExpandedActivityGroups, setExpandedActivityGroups: noop }),
}))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: false, reveal: noop }) }))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: ({ viewportRef, children }: any) => h('div', { ref: viewportRef, 'data-testid': 'viewport' }, h('div', null, children)) }))
mock.module('@/components/app-shell/input', () => ({ ChatInputZone: () => h('div', { 'data-testid': 'composer' }) }))
mock.module('@/components/markdown', () => ({ Markdown: () => null, StreamingMarkdown: () => null, CollapsibleMarkdownProvider: ({ children }: any) => children }))
mock.module('@/components/chat/AuthRequestCard', () => ({ MemoizedAuthRequestCard: () => null }))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))

// --- The real memoized TurnCard, mounted as-is ------------------------------
// NOTE: these relative imports stay BEFORE the '@polo-ai/ui' mock below — none
// of them touch the barrel. Mocking BEFORE anything imports the barrel keeps
// its own chunk-loader cycle (error-reporting → '@polo-ai/ui') out of this
// process; the chunk-loader stubs below cover that importer instead.
const { TurnCard: RealTurnCard } = await import('../../../../../../packages/ui/src/components/chat/TurnCard')
const turnUtils = await import('../../../../../../packages/ui/src/components/chat/turn-utils')
const layout = await import('../../../../../../packages/ui/src/lib/layout')
/** Render-counting proxy AROUND the real memoized TurnCard: the wrapper's
 * body runs whenever ChatDisplay renders it; the real memo comparator inside
 * still decides whether the card's body runs. */
const CountingTurnCard = (props: any) => { bump('TurnCardWrapper'); return h(RealTurnCard, props) }

mock.module('@polo-ai/ui', () => ({
  // POO-678 fixture addendum: POO-260 U-C6 mounts MemoryNoticeLine (named barrel import) in ChatDisplay — inert here, not this suite's subject.
  MemoryNoticeLine: () => null,
  ...turnUtils,
  ...layout,
  TurnCard: CountingTurnCard,
  UserMessageBubble: ({ content }: any) => h('div', null, content),
  asRecord: (v: any) => v && typeof v === 'object' ? v : undefined,
  Spinner: noop, parseReadResult: noop, parseBashResult: noop, parseGrepResult: noop,
  parseGlobResult: noop, extractOverlayData: noop, extractOverlayCards: noop,
  ActivityCardsOverlay: noop, CodePreviewOverlay: noop, MultiDiffPreviewOverlay: noop,
  TerminalPreviewOverlay: noop, GenericOverlay: noop, JSONPreviewOverlay: noop,
  DocumentFormattedMarkdownOverlay: noop, detectLanguage: noop,
  getAnnotationNoteText: noop, isAnnotationFollowUpSent: noop,
  extractAnnotationSelectedText: noop, normalizeFollowUpText: noop,
  // Chunk-loader stubs (error-reporting's captureException imports these).
  loadChunkWithFreshUrl: (load: () => Promise<unknown>) => load,
  pickChunkExport: (mod: any) => mod?.default ?? mod,
}))

const { ChatDisplay } = await import('../../components/app-shell/ChatDisplay')
const { Provider } = await import('jotai')
const {
  initializeSessionsAtom,
  sessionAtomFamily,
  updateSessionAtom,
  windowWorkspaceIdAtom,
} = await import('../../atoms/sessions')
const { useEventProcessor } = await import('../useEventProcessor')
const { useTextDeltaCoalescer } = await import('../useTextDeltaCoalescer')
const { routeAgentEvent } = await import('../route-agent-event')
const { STREAM_TEXT_COMMIT_MIN_INTERVAL_MS } = await import('../text-delta-coalescer')
const { createRoot } = await import('react-dom/client')
const { useAtomValue, useSetAtom, useStore } = await import('jotai')

type Session = import('../../../shared/types').Session
type AgentEvent = import('../types').AgentEvent

const SESSION_ID = 's1'

/** Render-count instrumentation: function bodies bump per render — both the
 * cumulative map (assertions) and the per-commit window (the hook snapshot). */
const renderCounts: Record<string, number> = {}
const bump = (name: string) => {
  renderCounts[name] = (renderCounts[name] ?? 0) + 1
  renderCountsSnapshot[name] = (renderCountsSnapshot[name] ?? 0) + 1
}

function baseSession(): Session {
  return {
    id: SESSION_ID,
    workspaceId: 'ws-1',
    workspaceName: 'Test workspace',
    name: 's1',
    lastMessageAt: 1,
    isProcessing: true,
    messages: [
      { id: 'u0', role: 'user', content: 'question', timestamp: 1, isIntermediate: false, isStreaming: false },
    ],
  } as unknown as Session
}

function delta(text: string, turnId: string): AgentEvent {
  return { type: 'text_delta', sessionId: SESSION_ID, delta: text, turnId } as AgentEvent
}

/** The ChatPage replica: subscribes to the per-session atom and renders the
 * REAL ChatDisplay with the session value. */
function ChatPageReplica() {
  bump('ChatPageReplica')
  const session = useAtomValue(sessionAtomFamily(SESSION_ID))
  return h('div', { 'data-testid': 'chat-page' },
    session ? h(ChatDisplay, {
      session,
      onSendMessage: noop,
      onOpenFile: noop,
      onOpenUrl: noop,
      onOpenSourceUrl: noop,
      onOpenProjectAsset: noop,
      onOpenProjectEntry: noop,
      currentModel: 'model',
    }) : null)
}

/** The Root replica: reads the shared workspace atom above the shell. */
function RootReplica({ children }: { children: React.ReactNode }) {
  bump('RootReplica')
  const workspaceId = useAtomValue(windowWorkspaceIdAtom)
  return h('div', { 'data-testid': 'root-replica', 'data-ws': String(workspaceId) }, children)
}

/** The App replica: coalescer + commitAgentEvent's streaming branch. */
function DriverHarness({ onReady, initial }: {
  onReady: (port: { route: (event: AgentEvent) => void }) => void
  initial: Session
}) {
  bump('DriverHarness')
  const initializeSessions = useSetAtom(initializeSessionsAtom)
  const updateSessionDirect = useSetAtom(updateSessionAtom)
  const store = useStore()
  const { processAgentEvent } = useEventProcessor()

  const commitRef = React.useRef<(event: AgentEvent) => void>(() => {})
  commitRef.current = (event: AgentEvent) => {
    const atomSession = store.get(sessionAtomFamily(event.sessionId)) ?? null
    const { session: updatedSession, effects } = processAgentEvent(event, atomSession, 'ws-1')
    void effects
    updateSessionDirect(event.sessionId, () => updatedSession)
  }

  const coalescer = useTextDeltaCoalescer((event) => commitRef.current(event))

  React.useEffect(() => {
    initializeSessions([initial])
    onReady({
      route: (event: AgentEvent) => {
        routeAgentEvent(event, event.sessionId, coalescer, (routed) => commitRef.current(routed))
      },
    })
  }, [])

  return null
}

function HarnessApp({ onReady, initial }: {
  onReady: (port: { route: (event: AgentEvent) => void }) => void
  initial: Session
}) {
  return h(Provider, null,
    h(RootReplica, null,
      h(DriverHarness, { onReady, initial }),
      h(ChatPageReplica)))
}

/** Flush one macrotask (real timers — the coalescer lands via setTimeout). */
const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function makeHarness() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const portHolder: { port?: { route: (event: AgentEvent) => void } } = {}
  root.render(h(HarnessApp, {
    onReady: (port) => { portHolder.port = port },
    initial: baseSession(),
  }))
  return { container, root, portHolder }
}

describe('POO-423 one text landing = one root commit (real ChatDisplay)', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('a text landing renders exactly once, in exactly 1 root commit, without any App-level re-render', async () => {
    const { root, container, portHolder } = makeHarness()
    await settle(80)
    if (!portHolder.port) {
      console.log('[POO-423 real-tree] mount FAILED; commits so far:', JSON.stringify(commits), 'dom:', container.innerHTML.slice(0, 400))
      root.unmount()
      throw new Error('driver effect never ran')
    }

    // Prime the throttle window AND settle past the preview's 500 ms
    // useThrottledValue window, so the landing below is a preview LEADING
    // edge — the path whose commit window discriminates the POO-423
    // render-phase derivation from the pre-POO-423 layout-effect apply (the
    // base showed the nested `priority=1 via flushSyncCallbacks` commit
    // exactly here; a settle inside the window took the trailing path, where
    // the base layout effect never fires and the test loses its power).
    portHolder.port.route(delta('Hello ', 't1'))
    await settle(620)
    renderCounts.RootReplica = 0
    renderCounts.ChatPageReplica = 0
    renderCounts.DriverHarness = 0

    // ONE landing through the coalescer timer path (the real client's `…0 100
    // 0…` cadence). Count the commits inside the landing window (the timer
    // lands ≤100 ms after buffering; the display throttle's own trailing
    // timer fires at ≥300 ms and stays outside this window).
    const baseline = commits.length
    portHolder.port.route(delta(' world', 't1'))
    await settle(STREAM_TEXT_COMMIT_MIN_INTERVAL_MS + 40)
    const landingWindowCommits = commits.slice(baseline)

    // TurnCard's response buffer hides streamed content for ~500 ms (stream-
    // render-count recipe pauses 700 ms) — wait it out before the byte check.
    await settle(700)

    const content = document.querySelector('[data-testid="viewport"]')?.textContent
    expect(content).toContain('Hello')
    expect(content).toContain(' world')

    expect(landingWindowCommits).toHaveLength(1)
    expect(landingWindowCommits[0].priority).toBe(3) // default lane only
    // The re-render stays scoped to the session subscriber: the App-level
    // stand-ins (root replica, provider band) and the driver never re-render.
    expect(renderCounts.ChatPageReplica).toBe(1)
    expect(renderCounts.RootReplica).toBe(0)
    expect(renderCounts.DriverHarness).toBe(0)
    // Rule 03 on the PerformedWork signal (cleared after every walk, so the
    // set means "actually re-rendered since the previous commit"): the leaf
    // updated, nothing above it did.
    const performedInLanding = new Set<string>()
    for (const commit of landingWindowCommits) {
      for (const name of commit.performed) performedInLanding.add(name)
    }
    expect(performedInLanding.has('ChatPageReplica')).toBe(true)
    expect(performedInLanding.has('RootReplica')).toBe(false)
    expect(performedInLanding.has('DriverHarness')).toBe(false)

    root.unmount()
  })
})
