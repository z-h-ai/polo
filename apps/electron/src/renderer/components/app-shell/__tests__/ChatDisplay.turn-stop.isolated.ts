/** POO-479 unit 4: the processing status lines localize from the machine
 * statusType (compacting / continuing) and the turn-stop notes render the
 * chat.turnStop.* copy with the「重新发送」affordance on no_response /
 * compaction_failed. Same harness pattern as ChatDisplay.thinking-indicator
 * (isolated render, module mocks). Run alone to keep module mocks isolated. */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'

GlobalRegistrator.register()
// The ChatDisplay graph reads persisted preferences on mount (same stub as
// ChatDisplay.jump-to-latest.isolated.ts).
;(window as unknown as { electronAPI: unknown }).electronAPI = {
  readPreferences: async () => ({ content: '{}' }),
}
const { render, cleanup, fireEvent, act } = await import('@testing-library/react')

function noopStub() { return () => null }

// Deterministic translation: the POO-479 keys carry DISTINGUISHABLE zh copy
// so assertions can tell the phases apart; every other key echoes itself.
mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'chat.processing.compacting') return '正在整理之前的对话…'
      if (key === 'chat.processing.continuing') return '正在接着写…'
      if (key === 'chat.turnStop.incomplete') return '这部分没写完，先停了。你回一句，它就接着做。'
      if (key === 'chat.turnStop.stalled') return '助手长时间没有响应，先停了。你回一句，它就接着做。'
      if (key === 'chat.turnStop.noResponse') return '这条消息没有得到回应。'
      if (key === 'chat.turnStop.compactionFailed') return '之前的对话没能整理完，这条消息还没发出去。'
      if (key === 'chat.resendLastMessage') return '重新发送'
      return key
    },
    i18n: { language: 'zh-Hans' },
  }),
}))
mock.module('motion/react', () => ({
  AnimatePresence: ({ children }: any) => {
    const child = Array.isArray(children) ? children[0] : children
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
  has() { return true },
  get(target, prop: string) {
    if (prop in target) return target[prop]
    return () => null
  },
}))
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
  ...turnUtils,
  ...layout,
  ...icons,
  ...Object.fromEntries(uiExportNames.map(name => [name, stubComponent(name)])),
  Spinner: () => null,
  Tooltip: stubComponent('Tooltip'),
  TooltipTrigger: stubComponent('TooltipTrigger'),
  TooltipContent: stubComponent('TooltipContent'),
  TooltipProvider: stubComponent('TooltipProvider'),
  TurnCard: () => null, UserMessageBubble: ({ content }: any) => h('div', null, content),
  ActivityCardsOverlay: () => null, CodePreviewOverlay: () => null, MultiDiffPreviewOverlay: () => null,
  asRecord: (v: any) => v && typeof v === 'object' ? v : undefined,
  parseReadResult: noopStub(), parseBashResult: noopStub(), parseGrepResult: noopStub(),
  parseGlobResult: noopStub(), extractOverlayData: noopStub(), extractOverlayCards: noopStub(),
  TerminalPreviewOverlay: () => null, GenericOverlay: () => null, JSONPreviewOverlay: () => null,
  DocumentFormattedMarkdownOverlay: () => null, detectLanguage: noopStub(),
  getAnnotationNoteText: noopStub(), isAnnotationFollowUpSent: noopStub(),
  extractAnnotationSelectedText: noopStub(), normalizeFollowUpText: noopStub(),
}))

const { ProcessingIndicator, ChatDisplay } = await import('../ChatDisplay')

const tick = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
const text = () => document.body.textContent ?? ''
afterEach(() => { cleanup() })

describe('POO-479 ProcessingIndicator statusType', () => {
  it('compacting phase renders the localized copy instead of the raw English message', async () => {
    const now = Date.now()
    await act(async () => {
      render(h(ProcessingIndicator, {
        startTime: now - 125_000,
        statusMessage: 'Compacting context...',
        statusType: 'compacting',
      }))
    })
    expect(text()).toContain('正在整理之前的对话…')
    // The raw English string never reaches the user (spec 3.6).
    expect(text()).not.toContain('Compacting context')
    // The「· 已 X」suffix keeps coming from the existing timer (W4 A: 时间照走).
    expect(text()).toContain('正在整理之前的对话…')
    expect(text()).toMatch(/2:05/)
  })

  it('continuing phase renders the localized copy', async () => {
    const now = Date.now()
    await act(async () => {
      render(h(ProcessingIndicator, {
        startTime: now - 40_000,
        statusMessage: 'Continuing where it left off...',
        statusType: 'continuing',
      }))
    })
    expect(text()).toContain('正在接着写…')
    expect(text()).not.toContain('Continuing where it left off')
  })

  it('an untyped status keeps the raw message (non-Pi backends unchanged)', async () => {
    const now = Date.now()
    await act(async () => {
      render(h(ProcessingIndicator, {
        startTime: now - 2_000,
        statusMessage: 'Migrating snapshots…',
      }))
    })
    expect(text()).toContain('Migrating snapshots…')
  })
})

function turnStopSession(statusType: string): any {
  return {
    id: 's-turn-stop',
    workspaceId: 'ws',
    workspaceName: 'Test workspace',
    name: 'turn stop',
    lastMessageAt: 1,
    isProcessing: false,
    messages: [
      { id: 'u1', timestamp: 1, role: 'user', content: 'please write the report' },
      { id: 'a1', timestamp: 2, role: 'assistant', content: 'partial answer' },
      {
        id: 'note-1', timestamp: 3, role: 'info',
        content: '[stored fallback content]',
        statusType,
      },
    ],
  }
}

function noopSend(_message: string) { }
function noopUrl(_url: string) { }
const chatProps = (session: any, onSendMessage: (message: string) => void = noopSend) =>
  ({ session, onSendMessage, onOpenFile: noopStub, onOpenUrl: noopUrl, currentModel: 'model' })

describe('POO-479 turn-stop notes (spec 3.3/3.6)', () => {
  it('no_response renders the localized note AND the resend affordance, never the stored content', async () => {
    let sent: string[] = []
    const view = await act(async () => render(h(ChatDisplay, chatProps(turnStopSession('no_response'), (m: string) => { sent.push(m) }))))
    expect(text()).toContain('这条消息没有得到回应。')
    expect(text()).not.toContain('[stored fallback content]')
    const button = view.getByTestId('chat-interrupted-resend') as HTMLButtonElement
    expect(button.textContent).toBe('重新发送')
    fireEvent.click(button)
    expect(sent).toEqual(['please write the report'])
  })

  it('compaction_failed renders the localized note AND the resend affordance', async () => {
    const view = await act(async () => render(h(ChatDisplay, chatProps(turnStopSession('compaction_failed')))))
    expect(text()).toContain('之前的对话没能整理完，这条消息还没发出去。')
    expect(view.getByTestId('chat-interrupted-resend')).not.toBeNull()
  })

  it('turn_incomplete renders the note WITHOUT a button (spec 4: buttons stay 继续/重新发送 only)', async () => {
    const view = await act(async () => render(h(ChatDisplay, chatProps(turnStopSession('turn_incomplete')))))
    expect(text()).toContain('这部分没写完，先停了。你回一句，它就接着做。')
    expect(view.queryByTestId('chat-interrupted-resend')).toBeNull()
  })

  it('turn_stalled renders the note WITHOUT a button', async () => {
    const view = await act(async () => render(h(ChatDisplay, chatProps(turnStopSession('turn_stalled')))))
    expect(text()).toContain('助手长时间没有响应，先停了。你回一句，它就接着做。')
    expect(view.queryByTestId('chat-interrupted-resend')).toBeNull()
  })
})
