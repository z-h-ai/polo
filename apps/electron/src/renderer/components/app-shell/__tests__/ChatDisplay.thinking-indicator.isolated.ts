/** POO-436: ProcessingIndicator thinking-progress copy. Renders the exported
 * indicator in isolation (same harness pattern as ChatDisplay.jump-to-latest).
 * Run alone to keep module mocks isolated. */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'

GlobalRegistrator.register()
const { render, cleanup, act } = await import('@testing-library/react')

function noopStub() { return () => null }

// Deterministic translation: only the new key interpolates, mirroring the
// real zh-Hans copy "深度思考中 · 已 {{elapsed}}"; every rotation key echoes
// itself so assertions can tell the modes apart.
mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key === 'chat.processing.thinkingElapsed' && vars ? `深度思考中 · 已 ${vars.elapsed}` : key,
    i18n: { language: 'zh-Hans' },
  }),
}))
mock.module('motion/react', () => ({
  // POO-436 review N2: record the crossfade key the component hands to
  // AnimatePresence so the fade identity is observable in tests.
  AnimatePresence: ({ children }: any) => {
    const child = Array.isArray(children) ? children[0] : children
    if (child?.key !== undefined && child?.key !== null) capturedCrossfadeKeys.push(String(child.key))
    return children
  },
  motion: {
    div: React.forwardRef(({ children, ...props }: any, ref: any) => h('div', { ...props, ref }, children)),
    span: ({ children }: any) => h('span', null, children),
  },
}))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: ({ children }: any) => h('div', null, children) }))
mock.module('@/components/markdown', () => ({ Markdown: () => null, StreamingMarkdown: () => null, CollapsibleMarkdownProvider: ({ children }: any) => children }))
mock.module('@/components/chat/AuthRequestCard', () => ({ MemoizedAuthRequestCard: () => null }))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/context/AppShellContext', () => new Proxy({
  useAppShellContext: () => ({ isFocusedPanel: true }),
  useOptionalAppShellContext: () => ({ isFocusedPanel: true }),
} as Record<string, any>, {
  // Any other hook the graph imports resolves to a null-returning hook.
  has() { return true },
  get(target, prop: string) {
    if (prop in target) return target[prop]
    return () => null
  },
}))
// ChatInputZone imports AppShellContext via a RELATIVE specifier, which the
// alias mock above does not intercept — stub the whole input module instead
// (same as ChatDisplay.jump-to-latest.isolated.ts).
mock.module('@/components/app-shell/input', () => ({
  ChatInputZone: (props: any) => h('textarea', { 'data-testid': 'composer', onChange: props?.inputProps?.onInputChange }),
}))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: () => {} }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], killTask: () => {} }) }))
mock.module('@/hooks/useTurnCardExpansion', () => ({ useTurnCardExpansion: () => ({ expandedTurns: new Set(), toggleTurn: () => {}, expandedActivityGroups: {}, setExpandedActivityGroups: () => {} }) }))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: false, reveal: () => {} }) }))
const turnUtils = await import('../../../../../../../packages/ui/src/components/chat/turn-utils')
const layout = await import('../../../../../../../packages/ui/src/lib/layout')
const icons = await import('../../../../../../../packages/ui/src/components/icons/index.ts')
const stubComponent = (name: string) => function Stub(props: any) { return h('div', { 'data-stub': name }, props?.children ?? null) }
// Every name the real @polo-ai/ui index exports, so ANY module in the
// ChatDisplay import graph finds its import (values stubbed; the functional
// utilities keep their real implementations via the spreads above).
const { readFileSync } = await import('node:fs')
const { join } = await import('node:path')
const uiIndexSource = readFileSync(
  join(import.meta.dir, '../../../../../../../packages/ui/src/index.ts'),
  'utf-8',
)
const uiExportNames = Array.from(new Set(
  uiIndexSource
    .replace(/export type[^;]+;/g, '')
    .replace(/export \{[^}]*\} from[^;]*;/g, match =>
      match.replace(/export \{/, '').replace(/\} from[\s\S]*/, '')
    )
    .replace(/export \* from[^;]*;/g, '')
    .split(',')
    .map(name => name.trim().replace(/^type | as .*$/, '').trim())
    .filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
))
mock.module('@polo-ai/ui', () => ({
  // POO-678 fixture addendum: POO-260 U-C6 mounts MemoryNoticeLine (named barrel import) in ChatDisplay — inert here, not this suite's subject.
  MemoryNoticeLine: () => null,
  ...turnUtils,
  ...layout,
  ...icons,
  ...Object.fromEntries(uiExportNames.map(name => [name, stubComponent(name)])),
  Spinner: () => null,
  Tooltip: stubComponent('Tooltip'),
  TooltipTrigger: stubComponent('TooltipTrigger'),
  TooltipContent: stubComponent('TooltipContent'),
  TooltipProvider: stubComponent('TooltipProvider'),
  TurnCard: () => null, UserMessageBubble: () => null,
  ActivityCardsOverlay: () => null, CodePreviewOverlay: () => null, MultiDiffPreviewOverlay: () => null,
  asRecord: (v: any) => v && typeof v === 'object' ? v : undefined,
  parseReadResult: noopStub(), parseBashResult: noopStub(), parseGrepResult: noopStub(),
  parseGlobResult: noopStub(), extractOverlayData: noopStub(), extractOverlayCards: noopStub(),
  TerminalPreviewOverlay: () => null, GenericOverlay: () => null, JSONPreviewOverlay: () => null,
  DocumentFormattedMarkdownOverlay: () => null, detectLanguage: noopStub(),
  getAnnotationNoteText: noopStub(), isAnnotationFollowUpSent: noopStub(),
  extractAnnotationSelectedText: noopStub(), normalizeFollowUpText: noopStub(),
}))

const { ProcessingIndicator } = await import('../ChatDisplay')
const { handleInterrupted } = await import('../../../event-processor/handlers/session')
const { processEvent } = await import('../../../event-processor/processor')

const capturedCrossfadeKeys: string[] = []
const tick = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
const text = () => document.body.textContent ?? ''
afterEach(() => { cleanup() })

describe('POO-436 thinking indicator', () => {
  it('shows the real thinking progress while a stretch is open, seconds ticking', async () => {
    const now = Date.now()
    await act(async () => {
      render(h(ProcessingIndicator, { startTime: now - 12_000, thinkingSince: now - 5_000 }))
    })

    // Elapsed derives from thinkingSince (5 s), NOT from the turn start (12 s).
    expect(text()).toContain('深度思考中 · 已 5s')

    await tick(1100)
    expect(text()).toContain('深度思考中 · 已 6s')
  })

  it('restores the ordinary behaviour when the stretch ends', async () => {
    const now = Date.now()
    const view = await act(async () => {
      const r = render(h(ProcessingIndicator, { startTime: now - 12_000, thinkingSince: now - 5_000 }))
      return r
    })
    expect(text()).toContain('深度思考中 · 已')

    await act(async () => {
      view.rerender(h(ProcessingIndicator, { startTime: now - 12_000 }))
    })
    // Thinking copy gone; back to the rotating key + elapsed suffix.
    expect(text()).not.toContain('深度思考中')
    expect(text()).toMatch(/chat\.processing\./)
    await tick(1100)
    expect(text()).toContain('13s')
  })


  it('crossfade key pins while the thinking timer ticks, but changes across different status messages (POO-436 review N2)', async () => {
    const now = Date.now()
    capturedCrossfadeKeys.length = 0
    const view = await act(async () => render(h(ProcessingIndicator, { startTime: now - 12_000, thinkingSince: now - 5_000 })))
    await tick(1100)
    // Per-second elapsed updates must keep ONE identity ('thinking') — pinning
    // anything else here would re-run the fade every second.
    expect(capturedCrossfadeKeys.filter(k => k === 'thinking').length).toBeGreaterThanOrEqual(2)

    // Two consecutive DIFFERENT status messages must own their own keys so the
    // crossfade between them still runs (the round-1 bug: key pinned to
    // 'status' killed this fade).
    capturedCrossfadeKeys.length = 0
    await act(async () => { view.rerender(h(ProcessingIndicator, { startTime: now - 12_000, statusMessage: '正在读取文件' })) })
    const first = capturedCrossfadeKeys.at(-1)
    await act(async () => { view.rerender(h(ProcessingIndicator, { startTime: now - 12_000, statusMessage: '正在写入文件' })) })
    const second = capturedCrossfadeKeys.at(-1)
    expect(first).toBe('正在读取文件')
    expect(second).toBe('正在写入文件')
    expect(second).not.toBe(first)
  })

  it('a Stop leaves no dangling thinking timer (interrupted path clears)', async () => {
    const now = Date.now()
    const state: any = {
      session: {
        id: 's', messages: [], lastMessageAt: 1, isProcessing: true,
        thinkingSince: now - 5_000,
      },
      streaming: null,
    }
    const interrupted = processEvent(state, { type: 'interrupted', sessionId: 's' } as any)
    expect(interrupted.state.session.thinkingSince).toBeUndefined()

    const view = await act(async () => {
      const r = render(h(ProcessingIndicator, { startTime: now - 12_000, thinkingSince: now - 5_000 }))
      return r
    })
    await act(async () => {
      view.rerender(h(ProcessingIndicator, {
        startTime: now - 12_000,
        thinkingSince: (interrupted.state.session as any).thinkingSince,
      }))
    })
    expect(text()).not.toContain('深度思考中 · 已')
  })

  it('stop also clears when driven through handleInterrupted directly', () => {
    const state: any = {
      session: { id: 's', messages: [], lastMessageAt: 1, isProcessing: true, thinkingSince: Date.now() },
      streaming: null,
    }
    const next = handleInterrupted(state, { type: 'interrupted', sessionId: 's' } as any)
    expect(next.state.session.thinkingSince).toBeUndefined()
  })
})
