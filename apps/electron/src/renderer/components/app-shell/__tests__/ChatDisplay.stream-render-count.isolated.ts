/**
 * POO-416 C6-④ — historical TurnCard render count under a streaming delta
 * storm, on the REAL ChatDisplay + the REAL memoized TurnCard.
 *
 * 200 streaming text deltas re-render ChatDisplay; the turn structural
 * sharing (C3) keeps every historical turn's activities/response identity,
 * and the TurnCard memo comparator must skip every completed history card.
 * Render counts are observed with a React Profiler wrapped around the real
 * memoized TurnCard — a bailed-out (skipped) subtree does not commit, so the
 * profiler stays silent for skipped history cards.
 *
 * Harness family: ChatDisplay.jump-to-latest.isolated.ts (ChatDisplay for
 * real, heavy boundaries stubbed) + genui-card-reply-order.isolated.ts (the
 * REAL TurnCard loads with ../markdown, motion and i18n at their boundaries).
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/ChatDisplay.stream-render-count.isolated.ts`
 */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'
import type { Session } from '../../../../shared/types'

if (typeof window === 'undefined') GlobalRegistrator.register()

const { render, cleanup, act } = await import('@testing-library/react')
const i18next = (await import('i18next')).default
if (!i18next.isInitialized) await i18next.init({ lng: 'en', resources: {} })

const noop = () => {}
globalThis.ResizeObserver = class ResizeObserverStub {
  observe() {} unobserve() {} disconnect() {}
} as unknown as typeof ResizeObserver
window.electronAPI = {
  getSendMessageKey: async () => 'enter',
  readPreferences: async () => ({ content: '{}' }),
} as unknown as typeof window.electronAPI

// --- TurnCard's own boundaries (same recipe as genui-card-reply-order) ------
const stableTranslate = (key: string) => key
/** Every REAL render of the markdown leaf bumps a global epoch written into
 * the DOM — TurnCard renders markdown through this leaf, so a per-turn epoch
 * that stays flat proves its card did not re-render (a React Profiler can
 * NOT make that distinction: it also fires when the memo comparator bails). */
let markdownEpoch = 0
const CountingMarkdown = ({ children }: { children?: React.ReactNode }) =>
  h('div', { 'data-testid': 'mock-markdown', 'data-epoch': String(++markdownEpoch) }, children)
// The specifier must resolve to the SAME module TurnCard imports ('../markdown'
// relative to packages/ui/src/components/chat/) — resolved from THIS file.
mock.module('../../../../../../../packages/ui/src/components/markdown/index.ts', () => ({
  Markdown: CountingMarkdown,
  // POO-421 B3: the streaming branch renders the leaf through the
  // ShallowMemoMarkdown slot. The stub stays UNmemoized, so it counts EVERY
  // render of the streaming card — not only the rerenders where its
  // displayed text advanced (that narrowing is what the production memo
  // contributes, and exactly what the assertions below must detect).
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
  useTranslation: () => ({ t: stableTranslate, i18n: { language: 'en' } }),
  I18nextProvider: ({ children }: { children?: React.ReactNode }) => children,
}))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))

// --- ChatDisplay's own boundaries (same recipe as jump-to-latest) -----------
mock.module('@/lib/perf', () => ({
  rendererPerf: { startSessionSwitch: () => {}, markSessionSwitch: () => {}, endSessionSwitch: () => {} },
}))
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: true, onCreateSession: async () => { throw new Error('not used') } }) }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: noop }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], killTask: noop }) }))
// Stable identities matter: the TurnCard comparator compares
// expandedActivityGroups by reference.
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
const { TurnCard: RealTurnCard } = await import('../../../../../../../packages/ui/src/components/chat/TurnCard')
const turnUtils = await import('../../../../../../../packages/ui/src/components/chat/turn-utils')
const layout = await import('../../../../../../../packages/ui/src/lib/layout')

mock.module('@polo-ai/ui', () => ({
  // POO-678 fixture addendum: POO-260 U-C6 mounts MemoryNoticeLine (named barrel import) in ChatDisplay — inert here, not this suite's subject.
  MemoryNoticeLine: () => null,
  ...turnUtils,
  ...layout,
  TurnCard: RealTurnCard,
  UserMessageBubble: ({ content }: any) => h('div', null, content),
  asRecord: (v: any) => v && typeof v === 'object' ? v : undefined,
  Spinner: noop, parseReadResult: noop, parseBashResult: noop, parseGrepResult: noop,
  parseGlobResult: noop, extractOverlayData: noop, extractOverlayCards: noop,
  ActivityCardsOverlay: noop, CodePreviewOverlay: noop, MultiDiffPreviewOverlay: noop,
  TerminalPreviewOverlay: noop, GenericOverlay: noop, JSONPreviewOverlay: noop,
  DocumentFormattedMarkdownOverlay: noop, detectLanguage: noop,
  getAnnotationNoteText: noop, isAnnotationFollowUpSent: noop,
  extractAnnotationSelectedText: noop, normalizeFollowUpText: noop,
}))

const { ChatDisplay } = await import('../ChatDisplay')

const noopProps = () => ({
  onSendMessage: noop,
  onOpenFile: noop,
  onOpenUrl: noop,
  onOpenSourceUrl: noop,
  onOpenProjectAsset: noop,
  onOpenProjectEntry: noop,
  currentModel: 'model',
})

const HISTORY_TURNS = 6
/** 12 messages → 12 turns (6 user + 6 assistant), all inside the first page. */
function baseSession(id = 'perf'): Session {
  const messages = Array.from({ length: HISTORY_TURNS * 2 }, (_, index) => {
    const isUser = index % 2 === 0
    const turnIndex = Math.floor(index / 2)
    return {
      id: `${isUser ? 'u' : 'a'}${turnIndex}`,
      role: (isUser ? 'user' : 'assistant') as 'user' | 'assistant',
      content: isUser ? `question ${turnIndex}` : `answer ${turnIndex}`,
      timestamp: index + 1,
      isIntermediate: false,
      isStreaming: false,
    }
  })
  return {
    id,
    workspaceId: 'ws',
    workspaceName: 'Test workspace',
    name: id,
    lastMessageAt: HISTORY_TURNS * 2,
    isProcessing: false,
    messages,
  } as Session
}

/** Epochs keyed by TURN identity, not by snapshot timing. Each assistant
 * turn renders exactly one mocked markdown leaf, in turn order, so leaf at
 * DOM index i belongs to turn `a{i}` — the message id the wrapper's turnKey
 * (`assistant:msg:a{i}`) is derived from. Keying by turn keeps attribution
 * correct even if leaves are re-created or reordered mid-run. */
const turnKeyOf = (turnIndex: number): string => `assistant:msg:a${turnIndex}`
const epochByTurnKey = (nodes: HTMLElement[]): Map<string, number> => {
  const epochs = new Map<string, number>()
  nodes.forEach((node, index) => epochs.set(turnKeyOf(index), Number(node.dataset.epoch ?? '0')))
  return epochs
}

const streamStart = Date.now()
/** Realistic text delta: the streaming message grows by one WORD per delta
 * (the response-buffer logic shows content only after enough words AND a
 * minimum real-time buffer, mirroring live streams). */
function withStreamingContent(session: Session, content: string): Session {
  const messages = session.messages.map((message, index) => index === session.messages.length - 1
    ? { ...message, content, timestamp: streamStart, isStreaming: true }
    : message)
  return { ...session, messages, isProcessing: true }
}

afterEach(cleanup)

describe('POO-416 C6-④ history TurnCard render count under streaming', () => {
  it('200 streaming deltas re-render the streaming turn, never the history turns', async () => {
    const session = baseSession()
    let view: ReturnType<typeof render>
    await act(async () => { view = render(h(ChatDisplay, { session, ...noopProps() })) })
    const mountedView = view!

    // One markdown leaf per assistant turn, in turn order: a0..a5 — the last
    // one is the turn that streams.
    const markdownNodes = () => Array.from(mountedView.container.querySelectorAll('[data-testid="mock-markdown"]')) as HTMLElement[]
    expect(markdownNodes().length).toBe(HISTORY_TURNS)

    // Delta 1 flips isProcessing (the session starts streaming): the
    // groupMessagesByTurn options change, so rule 02 mandates ONE full
    // rebuild at the stream start. THAT commit is the baseline: from delta 2
    // on, history cards must never render again — across the buffer window,
    // the buffer resolve AND the whole storm. (The previous baseline at
    // delta 72 was taken ~70 increments too late and would have missed any
    // re-render in the first 71.) Baselines are keyed by turn identity; the
    // streaming card shows no markdown leaf until its response buffer
    // resolves, so its own baseline is captured when the leaf first appears.
    let streamedContent = 'answer 5'
    let epochsBaseline = new Map<string, number>()
    let streamingEpochBaseline: number | null = null
    for (let delta = 1; delta <= 200; delta++) {
      streamedContent = `${streamedContent} word${delta}`
      const next = withStreamingContent(session, streamedContent)
      await act(async () => { mountedView.rerender(h(ChatDisplay, { session: next, ...noopProps() })) })
      const nodes = markdownNodes()
      if (delta === 1) {
        epochsBaseline = epochByTurnKey(nodes)
        expect(epochsBaseline.size).toBe(HISTORY_TURNS - 1)
      }
      if (streamingEpochBaseline === null && nodes.length === HISTORY_TURNS) {
        streamingEpochBaseline = Number(nodes[HISTORY_TURNS - 1]?.dataset.epoch ?? 0)
      }
      if (delta === 20) {
        // Pause past the response buffer's 500ms minimum — a live stream is
        // seconds old by its twentieth delta.
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 700)) })
      }
      if (delta === 120) {
        // Give the streaming card's 300ms content throttle time to advance
        // at least once while the storm continues.
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
      }
    }

    const epochsAfterStorm = epochByTurnKey(markdownNodes())
    expect(epochsAfterStorm.size).toBe(HISTORY_TURNS)
    expect(streamingEpochBaseline).not.toBeNull()
    // THE CONTRACT: history cards' markdown leaves never re-rendered across
    // the 199 streaming increments.
    for (let turnIndex = 0; turnIndex < HISTORY_TURNS - 1; turnIndex++) {
      expect(epochsAfterStorm.get(turnKeyOf(turnIndex))).toBe(epochsBaseline.get(turnKeyOf(turnIndex)))
    }
    // Streaming card: its markdown leaf re-rendered as the throttled buffer
    // advanced (visible after the buffer window, updating through the storm).
    expect(epochsAfterStorm.get(turnKeyOf(HISTORY_TURNS - 1))!)
      .toBeGreaterThan(streamingEpochBaseline!)

    // The stream ends: the throttle flushes the FINAL content immediately
    // (ResponseCard effect — "streaming ended - show final content").
    const finishedMessages = session.messages.map((message, index) => index === session.messages.length - 1
      ? { ...message, content: streamedContent, timestamp: streamStart, isStreaming: false }
      : message)
    const finished = { ...session, messages: finishedMessages, isProcessing: false }
    await act(async () => { mountedView.rerender(h(ChatDisplay, { session: finished, ...noopProps() })) })

    // Sanity: the streamed content really landed in the DOM.
    expect(mountedView.container.textContent).toContain('word200')
  })

  it('a non-turn prop flip (distillWriteDisabled) renders each completed history card exactly once', async () => {
    // POO-416 review fix 2: the memo comparator historically ignored the
    // non-turn props, so once the completed cards started skipping renders
    // (stable callback adapters), an async prop flip froze into the cards'
    // last rendered value. distillWriteDisabled is the review's named case:
    // the POO-358 capability verdict lands after mount, and a card frozen at
    // `false` would keep the historical distill card writable (rule 16).
    // The comparator must unfreeze each card for EXACTLY that one commit —
    // not zero (stale prop) and not a per-render storm.
    const session = baseSession()
    let view: ReturnType<typeof render>
    await act(async () => { view = render(h(ChatDisplay, { session, ...noopProps(), distillWriteDisabled: false })) })
    const mountedView = view!

    const markdownNodes = () => Array.from(mountedView.container.querySelectorAll('[data-testid="mock-markdown"]')) as HTMLElement[]
    expect(markdownNodes().length).toBe(HISTORY_TURNS)
    const epochsAtMount = epochByTurnKey(markdownNodes())

    // Flip the non-turn prop WITHOUT touching session/isProcessing — the
    // turns memo does not recompute, so every card's turn-derived identities
    // stay identical and only the flipped prop may justify a re-render.
    await act(async () => { mountedView.rerender(h(ChatDisplay, { session, ...noopProps(), distillWriteDisabled: true })) })

    const epochsAfterFlip = epochByTurnKey(markdownNodes())
    expect(epochsAfterFlip.size).toBe(HISTORY_TURNS)
    // The epoch counter is GLOBAL (one increment per markdown leaf render),
    // so "each card rendered exactly once" is the conjunction of: the flip
    // commit produced exactly HISTORY_TURNS leaf renders in total, and every
    // node advanced (no card skipped) — pigeonhole, that is exactly one
    // render per card. (Per-node `after - before === 1` does NOT hold: the
    // other cards' MOUNT renders also sit between a node's two values.)
    const maxEpoch = (epochs: Map<string, number>): number => Math.max(...epochs.values())
    expect(maxEpoch(epochsAfterFlip) - maxEpoch(epochsAtMount)).toBe(HISTORY_TURNS)
    for (let turnIndex = 0; turnIndex < HISTORY_TURNS; turnIndex++) {
      const key = turnKeyOf(turnIndex)
      expect(epochsAfterFlip.get(key)!).toBeGreaterThan(epochsAtMount.get(key)!)
    }

    // A follow-up rerender with the SAME prop value must freeze them again.
    await act(async () => { mountedView.rerender(h(ChatDisplay, { session, ...noopProps(), distillWriteDisabled: true })) })
    const epochsAfterSettle = epochByTurnKey(markdownNodes())
    for (let turnIndex = 0; turnIndex < HISTORY_TURNS; turnIndex++) {
      expect(epochsAfterSettle.get(turnKeyOf(turnIndex))).toBe(epochsAfterFlip.get(turnKeyOf(turnIndex)))
    }
  })
})
