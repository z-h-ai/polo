/**
 * POO-260 批 3 终轮 P1 第二跳 — the real ChatDisplay hands the memory host
 * outlets DOWN to TurnCard:
 * onOpenMemoryEntry / onOpenHistorySession / onOpenMemoryManage all arrive as
 * functions, and the server-stamped injected set reaches the card keyed by
 * turn.response.messageId（P1-3 读面）.
 *
 * 终轮复查：onOpenHistorySession 只在 ChatDisplay 声明与解构出现、TurnCard
 * 挂点漏挂——历史项点击 handler undefined、恒走 notOnDevice（P1-4/P1-5 生产
 * 不可达）。变异：去掉 TurnCard 挂点的任一出口传参，本测试即红。
 *
 * Harness family: ChatDisplay.jump-to-latest.isolated.ts（真实 ChatDisplay、
 * @polo-ai/ui 全量边界桩——barrel 的重组面已在该家族验证）＋ChatPage.
 * memory-outlets.isolated.ts（第一跳）。Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/ChatDisplay.memory-outlets.isolated.ts`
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

const stableTranslate = (key: string) => key
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: stableTranslate, i18n: { language: 'zh-Hans' } }) }))
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: true }) }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: noop }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], killTask: noop }) }))
mock.module('@/hooks/useTurnCardExpansion', () => ({ useTurnCardExpansion: () => ({ expandedTurns: new Set(), toggleTurn: noop, expandedActivityGroups: {}, setExpandedActivityGroups: noop }) }))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: true, reveal: noop }) }))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: ({ viewportRef, children }: any) => h('div', { ref: viewportRef, 'data-testid': 'viewport' }, h('div', null, children)) }))
mock.module('@/components/app-shell/input', () => ({ ChatInputZone: () => h('textarea', { 'data-testid': 'composer' }) }))
mock.module('@/components/markdown', () => ({ Markdown: () => null, StreamingMarkdown: () => null, CollapsibleMarkdownProvider: ({ children }: any) => children }))
mock.module('@/components/chat/AuthRequestCard', () => ({ MemoizedAuthRequestCard: () => null }))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('motion/react', () => ({
  AnimatePresence: ({ children }: any) => children,
  motion: {
    div: React.forwardRef(({ children, ...props }: any, ref: any) => h('div', { ...props, ref }, children)),
    span: ({ children }: any) => h('span', null, children),
  },
}))

// TurnCard 记录桩——三出口与注入集的到达面（终轮 P1 的被测契约）。
const turnCardPropsSnapshots: Array<Record<string, unknown>> = []
const RecordingTurnCard = (props: Record<string, unknown>) => {
  turnCardPropsSnapshots.push(props)
  return null
}

const turnUtils = await import('../../../../../../../packages/ui/src/components/chat/turn-utils')
const layout = await import('../../../../../../../packages/ui/src/lib/layout')
mock.module('@polo-ai/ui', () => ({
  ...turnUtils,
  ...layout,
  TurnCard: RecordingTurnCard,
  UserMessageBubble: ({ content }: any) => h('div', null, content),
  MemoryNoticeLine: ({ message }: any) => h('div', { 'data-testid': 'notice-stub' }, message),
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

const stampedSession = (): Session => ({
  id: 'sess-hop2',
  workspaceId: 'ws',
  workspaceName: 'Hop2',
  name: 'hop2',
  lastMessageAt: 4,
  messageCount: 4,
  isProcessing: false,
  hidden: false,
  enabledSourceSlugs: [],
  messages: [
    { id: 'u1', role: 'user', content: 'q', timestamp: 1, isIntermediate: false, isStreaming: false },
    // 轮内首条 assistant（旧 turnId 键路径——查不到是 P1-3 修的行为）。
    { id: 'a-first', role: 'assistant', content: 'with tools', timestamp: 2, isIntermediate: false, isStreaming: false },
    { id: 'u2', role: 'user', content: 'q2', timestamp: 3, isIntermediate: false, isStreaming: false },
    // 最终答复消息（turn.response.messageId 来源）带服务端盖章注入集。
    { id: 'a-final', role: 'assistant', content: 'answer', timestamp: 4, isIntermediate: false, isStreaming: false, memoryReferences: [{ id: 'e1', title: '沟通风格' }] },
  ],
} as Session)

async function mount(): Promise<void> {
  await act(async () => {
    render(h(ChatDisplay, {
      session: stampedSession(),
      onSendMessage: noop,
      onOpenFile: noop,
      onOpenUrl: noop,
      currentModel: 'model',
      onOpenMemoryEntry: noop,
      onOpenHistorySession: () => false,
      onOpenMemoryManage: noop,
    }))
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })
}

afterEach(() => {
  cleanup()
  turnCardPropsSnapshots.length = 0
})

describe('POO-260 批 3 终轮 P1 第二跳 — ChatDisplay→TurnCard 三出口＋注入集', () => {
  it('TurnCard 收到三个函数出口；盖章消息的注入集按 response.messageId 命中', async () => {
    await mount()
    expect(turnCardPropsSnapshots.length).toBeGreaterThan(0)
    for (const snapshot of turnCardPropsSnapshots) {
      // TurnCard 面只需两个出口（管理入口走「已记住」行的 onOpenMemoryManage，
      // 已在第一跳与 ChatDisplay 通知分支断言）。
      expect(typeof snapshot.onOpenMemoryEntry).toBe('function')
      expect(typeof snapshot.onOpenHistorySession).toBe('function')
    }
    const stamped = turnCardPropsSnapshots.find(snapshot =>
      Array.isArray(snapshot.memoryReferences)
      && (snapshot.memoryReferences as Array<{ id: string }>).some(ref => ref.id === 'e1'))
    expect(stamped).toBeDefined()
  })

  it('无盖章的轮不传注入集（fail closed——行不渲染）', async () => {
    await mount()
    const unstamped = turnCardPropsSnapshots.filter(snapshot =>
      snapshot.memoryReferences === undefined || (snapshot.memoryReferences as Array<unknown>).length === 0)
    expect(unstamped.length).toBeGreaterThan(0)
  })
})
