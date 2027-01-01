/**
 * Anchored ephemeral draft cards (POO-253 skill draft / CMD-06 prompt draft)
 * inside the REAL ChatDisplay stream. The card must render at the
 * chronological position where the draft was proposed — after the turn that
 * proposed it, BEFORE the user's next message — and stay there as history
 * grows. The old behavior pinned the card to the stream tail, so every new
 * user message pushed it out of order.
 *
 * Review P1/P2 coverage: the card is a keyed SIBLING of the turn elements in
 * ONE array under ONE parent — rerenders that migrate the card between the
 * tail slot and mid-stream (a new user turn arriving) must MOVE the node, not
 * remount it (state loss), dismissing a card must not rebuild its turn, the
 * pagination slice remaps bucket keys, and tail cards render before the
 * ProcessingIndicator.
 *
 * Mount recipe identical to ChatDisplay.static-siblings.isolated.ts.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/ChatDisplay.anchored-draft-cards.isolated.ts`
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

// --- TurnCard's own boundaries (same recipe as static-siblings) -------------
const stableTranslate = (key: string) => key
mock.module('../../../../../../../packages/ui/src/components/markdown/index.ts', () => ({
  Markdown: ({ children }: { children?: React.ReactNode }) => h('div', null, children),
  ShallowMemoMarkdown: ({ children }: { children?: React.ReactNode }) => h('div', null, children),
  StreamingMarkdown: ({ children }: { children?: React.ReactNode }) => h('div', null, children),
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

// --- ChatDisplay's own boundaries -------------------------------------------
mock.module('@/lib/perf', () => ({
  rendererPerf: { startSessionSwitch: () => {}, markSessionSwitch: () => {}, endSessionSwitch: () => {} },
}))
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: true, onCreateSession: async () => { throw new Error('not used') } }), useOptionalAppShellContext: () => null }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: noop }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], addTask: noop, updateTaskProgress: noop, removeTask: noop, killTask: noop }) }))
mock.module('@/hooks/useTurnCardExpansion', () => ({
  useTurnCardExpansion: () => ({ expandedTurns: new Set<string>(), toggleTurn: noop, expandedActivityGroups: {}, setExpandedActivityGroups: noop }),
}))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: false, reveal: noop }) }))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: ({ viewportRef, children }: any) => h('div', { ref: viewportRef, 'data-testid': 'viewport' }, h('div', null, children)) }))
mock.module('@/components/markdown', () => ({ Markdown: () => null, StreamingMarkdown: () => null, CollapsibleMarkdownProvider: ({ children }: any) => children }))
mock.module('@/components/chat/AuthRequestCard', () => ({ MemoizedAuthRequestCard: () => null }))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
const stableCallableSkillsStub = { skills: [], loadFailed: false, reload: noop }
const stablePromptsStub = { prompts: [], canReview: false, loadFailed: false, reload: noop }
mock.module('@/atoms/projectCallableSkills', () => ({ useProjectCallableSkills: () => stableCallableSkillsStub }))
mock.module('@/atoms/projectPrompts', () => ({ useProjectPrompts: () => stablePromptsStub }))
mock.module('@/components/app-shell/ActiveOptionBadges', () => ({
  ActiveOptionBadges: () => null,
  PermissionModeDropdown: () => null,
  SessionInfoButton: () => null,
  StateBadge: () => null,
  resolveSessionStateBadge: () => null,
}))
mock.module('@/components/app-shell/GoalStrip', () => ({ GoalStrip: () => null }))
mock.module('@/components/app-shell/input', () => ({ ChatInputZone: () => h('div', { 'data-testid': 'composer' }) }))

// --- The real TurnCard + barrel boundaries -----------------------------------
const { TurnCard: RealTurnCard } = await import('../../../../../../../packages/ui/src/components/chat/TurnCard')
const turnUtils = await import('../../../../../../../packages/ui/src/components/chat/turn-utils')
const layout = await import('../../../../../../../packages/ui/src/lib/layout')
const lazyBoundary = await import('../../../../../../../packages/ui/src/components/lazy/LazyBoundary')
const fileClassification = await import('../../../../../../../packages/ui/src/lib/file-classification')

// User bubbles carry a marker so DOM order can be asserted.
mock.module('@polo-ai/ui', () => ({
  // POO-678 fixture addendum: POO-260 U-C6 mounts MemoryNoticeLine (named barrel import) in ChatDisplay — inert here, not this suite's subject.
  MemoryNoticeLine: () => null,
  ...turnUtils,
  ...layout,
  TurnCard: RealTurnCard,
  loadChunkWithFreshUrl: lazyBoundary.loadChunkWithFreshUrl,
  pickChunkExport: lazyBoundary.pickChunkExport,
  classifyFile: fileClassification.classifyFile,
  isPreviewableFileName: fileClassification.isPreviewableFileName,
  legacyOfficeKind: fileClassification.legacyOfficeKind,
  UserMessageBubble: ({ content }: any) => h('div', { 'data-testid': 'user-bubble', 'data-content': String(content) }, String(content)),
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

const stableDisplayProps = Object.freeze({
  onSendMessage: noop,
  onOpenFile: noop,
  onOpenUrl: noop,
  onOpenSourceUrl: noop,
  onOpenProjectAsset: noop,
  onOpenProjectEntry: noop,
  currentModel: 'model',
})

/** The real user session shape (261222-snug-falcon): user asks for a skill →
 * the assistant proposes the skill draft mid-turn (anchoredAt 250) → the user
 * sends a follow-up (t=300) which grows BELOW the card. */
function session(): Session {
  const messages = [
    { id: 'u0', role: 'user' as const, content: 'make a skill', timestamp: 100 },
    { id: 'a0', role: 'assistant' as const, content: 'answer 0', timestamp: 200, isIntermediate: false, isStreaming: false },
    { id: 'u1', role: 'user' as const, content: 'how to use it?', timestamp: 300 },
  ]
  return {
    id: 'anchored',
    workspaceId: 'ws',
    workspaceName: 'Test workspace',
    name: 'anchored',
    lastMessageAt: 300,
    isProcessing: false,
    messages,
  } as unknown as Session
}

function sessionWithFollowUp(): Session {
  const base = session()
  const messages = [...base.messages, { id: 'u2', role: 'user' as const, content: 'thanks, got it', timestamp: 400 }]
  return { ...base, messages, lastMessageAt: 400 } as unknown as Session
}

/** DOM order indexes of the given selectors, in document order. */
function orderOf(...selectors: string[]): number[] {
  const all = Array.from(document.body.querySelectorAll(selectors.join(',')))
  return selectors.map((selector) => {
    const el = document.body.querySelector(selector)
    if (!el) return -1
    return all.indexOf(el)
  })
}

/** Mount probe: counts mounts into a caller-owned counter (remount detector). */
function mountProbeFactory(counter: { n: number }) {
  return function MountProbe() {
    React.useEffect(() => { counter.n += 1 }, [])
    return h('div', { 'data-testid': 'mount-probe' })
  }
}

afterEach(cleanup)

describe('ChatDisplay — anchored ephemeral draft cards', () => {
  it('a draft proposed mid-turn renders BETWEEN its turn and the user’s next message, not at the tail', async () => {
    const skillCard = { id: 'd-skill', anchoredAt: 250, node: h('div', { 'data-testid': 'anchored-skill-card' }) }
    let view: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, {
        session: session(),
        ...stableDisplayProps,
        projectSkillDraftCards: [skillCard],
        projectPromptDraftCards: [],
      }))
    })
    expect(view!).toBeTruthy()

    const [q0, card, q1] = orderOf('[data-content="make a skill"]', '[data-testid="anchored-skill-card"]', '[data-content="how to use it?"]')
    expect(q0).toBeGreaterThanOrEqual(0)
    expect(card).toBeGreaterThan(0)
    expect(q1).toBeGreaterThan(0)
    // turn that proposed the draft → card → the user's follow-up
    expect(card).toBeGreaterThan(q0)
    expect(card).toBeLessThan(q1)
  })

  it('a draft anchored after the last turn renders at the stream tail (still above the input)', async () => {
    const skillCard = { id: 'd-skill', anchoredAt: 400, node: h('div', { 'data-testid': 'anchored-skill-card' }) }
    let view: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, {
        session: session(),
        ...stableDisplayProps,
        projectSkillDraftCards: [skillCard],
      }))
    })
    expect(view!).toBeTruthy()

    const [, q1, card] = orderOf('[data-content="make a skill"]', '[data-content="how to use it?"]', '[data-testid="anchored-skill-card"]')
    expect(card).toBeGreaterThan(q1)
  })

  it('a tail card that MIGRATES into the stream keeps its DOM node (no remount, state survives) — review P1', async () => {
    const counter = { n: 0 }
    const MountProbe = mountProbeFactory(counter)
    const skillCard = { id: 'd-skill', anchoredAt: 250, node: h(MountProbe) }
    // 锁回归的关键：初始 session 没有后续消息（u1 ts=300 > anchoredAt=250），
    // 卡片先落在尾部槽；新 turn 到达后才迁入流中。修复前代码在这里会重挂载
    // （mount 计数变 2），本用例在旧代码上必须失败。
    const tailOnly = (() => {
      const base = session()
      const messages = base.messages.slice(0, 2)
      return { ...base, messages, lastMessageAt: 200 } as unknown as Session
    })()
    let view: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, {
        session: tailOnly,
        ...stableDisplayProps,
        projectSkillDraftCards: [skillCard],
      }))
    })
    const mounted = view!
    expect(counter.n).toBe(1)

    // The user sends a follow-up: a new turn grows BELOW the card and the card
    // moves from the tail slot into mid-stream — the SAME keyed node must be
    // MOVED, not unmounted/remounted (a remount resets saved/editing state).
    await act(async () => {
      mounted.rerender(h(ChatDisplay, {
        session: sessionWithFollowUp(),
        ...stableDisplayProps,
        projectSkillDraftCards: [skillCard],
      }))
    })
    expect(counter.n).toBe(1)
    const [probe, q2] = orderOf('[data-testid="mount-probe"]', '[data-content="thanks, got it"]')
    expect(probe).toBeGreaterThanOrEqual(0)
    expect(q2).toBeGreaterThan(probe)
  })

  it('dismissing an anchored card does not rebuild the turn right after it — review P1 symptom 2', async () => {
    const skillCard = { id: 'd-skill', anchoredAt: 250, node: h('div', { 'data-testid': 'anchored-skill-card' }) }
    let view: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, {
        session: sessionWithFollowUp(),
        ...stableDisplayProps,
        projectSkillDraftCards: [skillCard],
      }))
    })
    const mounted = view!
    // 断言紧邻卡片其后那条 turn（弃卡前它的 key 在旧代码里会被 anchored- 前缀
    // 翻转导致重挂载）；"thanks" 那条在旧代码里 key 本来就不变，锁不住回归。
    const turnBefore = document.body.querySelector('[data-content="how to use it?"]')
    expect(turnBefore).toBeTruthy()

    // The card is dismissed (ChatPage drops it from the array).
    await act(async () => {
      mounted.rerender(h(ChatDisplay, {
        session: sessionWithFollowUp(),
        ...stableDisplayProps,
        projectSkillDraftCards: [],
      }))
    })
    const turnAfter = document.body.querySelector('[data-content="how to use it?"]')
    expect(turnAfter).toBe(turnBefore)
    expect(document.body.querySelector('[data-testid="anchored-skill-card"]')).toBeNull()
  })

  it('a card anchored above the pagination window is not rendered; one inside the window remaps correctly', async () => {
    // 26 single-message turns → startIndex = 26 - 20 = 6 (TURNS_PER_PAGE = 20).
    const messages = Array.from({ length: 26 }, (_, i) => ({
      id: i % 2 === 0 ? `u${i}` : `a${i}`,
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `msg ${i}`,
      timestamp: i * 10 + 5,
      ...(i % 2 === 1 ? { isIntermediate: false, isStreaming: false } : {}),
    }))
    const big = {
      id: 'paged',
      workspaceId: 'ws',
      workspaceName: 'Test workspace',
      name: 'paged',
      lastMessageAt: 260,
      isProcessing: false,
      messages,
    } as unknown as Session

    // turn idx 3 (msg 3, ts=35) is above the window → its card must not render;
    // a card anchored at ts=104 (between turn 9's ts=95 and turn 10's ts=105)
    // is inside the window → renders between turn 9 and the msg-10 user bubble
    // (assistant turns carry no data-content marker, so both anchors are USER
    // bubbles).
    const aboveCard = { id: 'd-above', anchoredAt: 35, node: h('div', { 'data-testid': 'card-above' }) }
    const insideCard = { id: 'd-inside', anchoredAt: 104, node: h('div', { 'data-testid': 'card-inside' }) }
    let view: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, {
        session: big,
        ...stableDisplayProps,
        projectSkillDraftCards: [aboveCard, insideCard],
      }))
    })
    expect(view!).toBeTruthy()

    expect(document.body.querySelector('[data-testid="card-above"]')).toBeNull()
    const [msg8, cardInside, msg10] = orderOf('[data-content="msg 8"]', '[data-testid="card-inside"]', '[data-content="msg 10"]')
    expect(msg8).toBeGreaterThanOrEqual(0)
    expect(cardInside).toBeGreaterThan(msg8)
    expect(msg10).toBeGreaterThan(cardInside)
  })

  it('a tail card renders BEFORE the ProcessingIndicator, not after it — review P2', async () => {
    const processing = { ...session(), isProcessing: true } as unknown as Session
    const skillCard = { id: 'd-skill', anchoredAt: 400, node: h('div', { 'data-testid': 'anchored-skill-card' }) }
    let view: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, {
        session: processing,
        ...stableDisplayProps,
        projectSkillDraftCards: [skillCard],
      }))
    })
    expect(view!).toBeTruthy()

    // ProcessingIndicator root carries the -mb-1 utility class.
    const [card, indicator] = orderOf('[data-testid="anchored-skill-card"]', '[class*="-mb-1"][class*="px-3"]')
    expect(card).toBeGreaterThanOrEqual(0)
    expect(indicator).toBeGreaterThan(0)
    expect(card).toBeLessThan(indicator)
  })
})
