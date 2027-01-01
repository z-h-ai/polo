/** POO-467 E2E BUG-1 — the deep-link focus landing. Real ChatDisplay; the
 * layout/IPC boundaries are stubbed (same harness family as
 * ChatDisplay.jump-to-latest.isolated.ts). Run alone to keep module mocks
 * isolated.
 *
 * Pins: the intent stays alive until the scroll LANDED and held (a post-scroll
 * layout shift re-scrolls instead of stranding the target out of view), the
 * default bottom-follow is suppressed while the intent is pending, and a
 * target that never renders gives up on the TTL alone. */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'
import type { Session } from '../../../../shared/types'

GlobalRegistrator.register()
const { render, cleanup, act } = await import('@testing-library/react')

const noop = () => {}
let focused = true
const observers = new Set<ResizeObserverStub>()
class ResizeObserverStub {
  constructor(public callback: () => void) { observers.add(this) }
  observe() {}
  unobserve() {}
  disconnect() { observers.delete(this) }
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver

// scrollIntoView records its target and simulates the landing by flipping the
// element's `mockRect` (read back through the rect getter the test installs).
const scrollCalls: HTMLElement[] = []
const scrollOptions: Array<{ block?: string; behavior?: string }> = []
const scrollIntoView = mock(function(this: HTMLElement, options?: boolean | ScrollIntoViewOptions) {
  scrollCalls.push(this)
  const normalized: { block?: string; behavior?: string } = {}
  if (typeof options === 'object' && options) {
    if (typeof options.block === 'string') normalized.block = options.block
    if (typeof options.behavior === 'string') normalized.behavior = options.behavior
  }
  scrollOptions.push(normalized)
  this.dataset.mockRect = 'centered'
})
HTMLElement.prototype.scrollIntoView = scrollIntoView
window.electronAPI = {
  getSendMessageKey: async () => 'enter',
  readPreferences: async () => ({ content: '{}' }),
} as unknown as typeof window.electronAPI
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-Hans' } }) }))
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: focused }) }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: noop }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], killTask: noop }) }))
mock.module('@/hooks/useTurnCardExpansion', () => ({ useTurnCardExpansion: () => ({ expandedTurns: new Set(), toggleTurn: noop, expandedActivityGroups: {}, setExpandedActivityGroups: noop }) }))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: false, reveal: noop }) }))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: ({ viewportRef, children }: any) => h('div', { ref: viewportRef, 'data-testid': 'viewport' }, h('div', null, children)) }))
mock.module('@/components/app-shell/input', () => ({ ChatInputZone: (props: any) => h('textarea', { 'data-testid': 'composer' }) }))
mock.module('@/components/markdown', () => ({ Markdown: () => null, StreamingMarkdown: () => null, CollapsibleMarkdownProvider: ({ children }: any) => children }))
mock.module('@/components/chat/AuthRequestCard', () => ({ MemoizedAuthRequestCard: () => null }))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('motion/react', () => ({
  AnimatePresence: ({ children }: any) => children,
  motion: {
    div: React.forwardRef(({ children, initial, animate, exit, transition, ...props }: any, ref: any) => h('div', { ...props, ref }, children)),
    span: ({ children }: any) => h('span', null, children),
  },
}))
const turnUtils = await import('../../../../../../../packages/ui/src/components/chat/turn-utils')
const layout = await import('../../../../../../../packages/ui/src/lib/layout')
mock.module('@polo-ai/ui', () => ({
  // POO-678 fixture addendum: POO-260 U-C6 mounts MemoryNoticeLine (named barrel import) in ChatDisplay — inert here, not this suite's subject.
  MemoryNoticeLine: () => null,
  ...turnUtils,
  ...layout,
  TurnCard: ({ response }: any) => h('div', null, response?.text ?? 'assistant'),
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

const sessionWith = (id: string, count: number): Session => ({
  id, workspaceId: 'ws', workspaceName: 'Test workspace', name: id, lastMessageAt: 1, isProcessing: false,
  messages: Array.from({ length: count }, (_, index) => ({
    id: `m${index}`,
    timestamp: index,
    role: index % 2 ? 'assistant' : 'user',
    content: `message ${index}`,
  })),
} as unknown as Session)

const props = (session: Session | null) => ({ session, onSendMessage: noop, onOpenFile: noop, onOpenUrl: noop, currentModel: 'model' })

const tick = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })

/** Real-layout rects for the landing verification (happy-dom has no layout):
 * the viewport is 600 tall, a centered turn spans 100..500, an "away" turn
 * sits entirely above the viewport (the first-open reset signature). */
const installLayout = (viewport: HTMLElement, wrapper: HTMLElement) => {
  Object.defineProperty(viewport, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ top: 0, bottom: 600, height: 600, width: 800, left: 0, right: 800 }),
  })
  Object.defineProperty(wrapper, 'getBoundingClientRect', {
    configurable: true,
    value: () => wrapper.dataset.mockRect === 'away'
      ? { top: -900, bottom: -400, height: 500, width: 800, left: 0, right: 800 }
      : { top: 100, bottom: 500, height: 400, width: 800, left: 0, right: 800 },
  })
}

/** The turn wrapper the focus scroll landed on: the last scroll target with
 * content (the ScrollOnMount bottom anchor is an empty div). */
const lastContentTarget = () => [...scrollCalls].reverse().find(el => el.textContent !== '')!

afterEach(() => {
  cleanup()
  focused = true
  scrollCalls.length = 0
  scrollOptions.length = 0
  scrollIntoView.mockClear()
})

describe('POO-467 E2E BUG-1 deep-link focus landing', () => {
  it('first open: the landing survives a post-scroll reset — re-scrolls, then consumes once', async () => {
    const session = sessionWith('deeplink', 6)
    const handled = mock(() => {})
    let view!: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, { ...props(session), messagesLoading: true, focusMessageId: 'm3', onFocusMessageHandled: handled }))
    })
    // Transcript arrives (the first-open lazy load completing). Every target
    // rides the turn itself (block:'start' head-aligned landing), so the
    // landing scroll targets the turn wrapper.
    await act(async () => {
      view.rerender(h(ChatDisplay, { ...props(session), messagesLoading: false, focusMessageId: 'm3', onFocusMessageHandled: handled }))
    })
    const wrapper = lastContentTarget()
    expect(wrapper).toBeDefined()
    const viewport = view.getByTestId('viewport') as HTMLElement
    installLayout(viewport, wrapper)
    // The immediate landing scroll already ran.
    expect(wrapper.dataset.mockRect).toBe('centered')
    const wrapperCalls = () => scrollCalls.filter(el => el === wrapper).length

    // Hold window: the intent is NOT consumed the moment the scroll ran.
    await tick(100)
    expect(handled.mock.calls.length).toBe(0)

    // The first-open layout churn pushes the target out of view (loading
    // exit / async growth signature)…
    wrapper.dataset.mockRect = 'away'
    // …the bottom-follow must not fight the pending intent.
    const callsBeforeObserver = scrollCalls.length
    await act(async () => { for (const observer of observers) observer.callback() })
    expect(scrollCalls.length).toBe(callsBeforeObserver)

    // …and the landing run re-scrolls it back once the shift settles.
    await tick(900)
    expect(wrapper.dataset.mockRect).toBe('centered')
    expect(wrapperCalls()).toBeGreaterThanOrEqual(2)

    // The landing held — consumed exactly once, after the hold.
    await tick(1300)
    expect(handled.mock.calls.length).toBe(1)
  })

  it('already-loaded session: one landing scroll, no re-scroll loop, consumed after the hold', async () => {
    const session = sessionWith('loaded', 6)
    const handled = mock(() => {})
    let view!: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, { ...props(session), focusMessageId: 'm3', onFocusMessageHandled: handled }))
    })
    const wrapper = lastContentTarget()
    expect(wrapper).toBeDefined()
    expect(scrollIntoView).toHaveBeenCalled()
    // No measurable layout in the test DOM → the landing is trusted; the
    // intent consumes after the hold without further scrolls.
    await tick(1400)
    expect(scrollCalls.filter(el => el === wrapper).length).toBe(1)
    expect(handled.mock.calls.length).toBe(1)
  })

  it('a target that never renders gives up on the TTL alone and stays quiet until then', async () => {
    const session = sessionWith('ghost', 4)
    const handled = mock(() => {})
    let view!: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, { ...props(session), focusMessageId: 'm-ghost', onFocusMessageHandled: handled }))
    })
    await tick(2000)
    expect(handled.mock.calls.length).toBe(0) // Still waiting, no early give-up.
    await tick(3600) // TTL (5 s) has now expired.
    expect(handled.mock.calls.length).toBe(1)
    expect(scrollCalls.filter(el => el.textContent !== '').length).toBe(0)
  }, 12000)

  it('12-23 user follow-up: the landing spot is the USER message before the reply — context visible, reply reads downward (block:start)', async () => {
    // Notification reading is start-to-finish: the event points at the reply
    // turn, but the landing must step back onto the user's own message so it
    // stays visible as the context, with the reply unrolling directly below.
    // Landing at the bottom (the first real-machine fix) showed only the
    // reply's tail and made the user hunt back up for their question — the
    // exact opposite of the reading flow. Landing on the bare reply turn
    // (the second fix) showed the answer without the question.
    const session = sessionWith('lastturn', 6)
    const handled = mock(() => {})
    let view!: ReturnType<typeof render>
    await act(async () => {
      view = render(h(ChatDisplay, { ...props(session), focusMessageId: 'm5', onFocusMessageHandled: handled }))
    })
    // m5 is the reply; its preceding turn m4 is the user message that asked
    // for it — the landing scroll rides THAT turn (block:'start').
    expect(scrollCalls.length).toBe(1)
    expect(scrollOptions.at(-1)?.block).toBe('start')
    expect(scrollCalls.at(-1)?.textContent).toContain('message 4')
    await tick(1400)
    expect(handled.mock.calls.length).toBe(1)

    // Same contract for an older seen entry: m1's asker is m0.
    scrollOptions.length = 0
    scrollCalls.length = 0
    await act(async () => {
      view.rerender(h(ChatDisplay, { ...props(session), focusMessageId: 'm1', onFocusMessageHandled: handled }))
    })
    expect(scrollOptions.at(-1)?.block).toBe('start')
    expect(scrollCalls.at(-1)?.textContent).toContain('message 0')
  }, 12000)
})
