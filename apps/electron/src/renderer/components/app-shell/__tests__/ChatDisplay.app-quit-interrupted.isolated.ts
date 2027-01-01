/** POO-469 (N8-A) — the response_interrupted marker's affordance copy.
 * Real ChatDisplay, layout/IPC and heavy leaf views replaced at their
 * boundaries (same harness pattern as ChatDisplay.jump-to-latest.isolated.ts).
 * Run alone to keep module mocks isolated. */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'
import type { Session } from '../../../../shared/types'

GlobalRegistrator.register()
const { render, cleanup, act } = await import('@testing-library/react')

const noop = () => {}

// Deterministic translation: every key echoes itself, so the button text
// assertions can tell the two branches apart.
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-Hans' } }) }))
let focused = true
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: focused }) }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: noop }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], killTask: noop }) }))
mock.module('@/hooks/useTurnCardExpansion', () => ({ useTurnCardExpansion: () => ({ expandedTurns: new Set(), toggleTurn: noop, expandedActivityGroups: {}, setExpandedActivityGroups: noop }) }))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: false, reveal: noop }) }))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: ({ viewportRef, children }: any) => h('div', { ref: viewportRef, 'data-testid': 'viewport' }, h('div', null, children)) }))
mock.module('@/components/app-shell/input', () => ({ ChatInputZone: (props: any) => h('textarea', { 'data-testid': 'composer', onChange: props?.inputProps?.onInputChange }) }))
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
const turnUtils = await import('../../../../../../../packages/ui/src/components/chat/turn-utils')
const layout = await import('../../../../../../../packages/ui/src/lib/layout')
const icons = await import('../../../../../../../packages/ui/src/components/icons/index.ts')
const stubComponent = (name: string) => function Stub(props: any) { return h('div', { 'data-stub': name }, props?.children ?? null) }
// Every name the real @polo-ai/ui index exports, so ANY module in the
// ChatDisplay import graph finds its import (same as the thinking-indicator
// isolated harness).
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
  TurnCard: ({ response }: any) => h('div', null, response?.text ?? 'assistant'),
  UserMessageBubble: ({ content }: any) => h('div', null, content),
  Spinner: () => null,
  Tooltip: stubComponent('Tooltip'),
  TooltipTrigger: stubComponent('TooltipTrigger'),
  TooltipContent: stubComponent('TooltipContent'),
  TooltipProvider: stubComponent('TooltipProvider'),
  asRecord: (v: any) => v && typeof v === 'object' ? v : undefined,
  parseReadResult: noop, parseBashResult: noop, parseGrepResult: noop,
  parseGlobResult: noop, extractOverlayData: noop, extractOverlayCards: noop,
  TerminalPreviewOverlay: () => null, GenericOverlay: () => null, JSONPreviewOverlay: () => null,
  DocumentFormattedMarkdownOverlay: () => null, detectLanguage: noop,
  getAnnotationNoteText: noop, isAnnotationFollowUpSent: noop,
  extractAnnotationSelectedText: noop, normalizeFollowUpText: noop,
  ActivityCardsOverlay: () => null, CodePreviewOverlay: () => null, MultiDiffPreviewOverlay: () => null,
}))

const { ChatDisplay } = await import('../ChatDisplay')

window.electronAPI = {
  getSendMessageKey: async () => 'enter',
  readPreferences: async () => ({ content: '{}' }),
} as unknown as typeof window.electronAPI

// A user turn killed mid-run, backfilled by the restart marker (last message
// — the affordance renders only at the transcript tail).
const session = (interruptReason?: 'app-quit'): Session => ({
  id: 'a', workspaceId: 'ws', workspaceName: 'Test workspace', name: 'a', lastMessageAt: 1, isProcessing: false,
  messages: [
    { id: 'u-1', timestamp: 1, role: 'user', content: 'do the thing' },
    {
      id: 'm-1',
      timestamp: 2,
      role: 'info',
      content: 'interrupted marker text',
      statusType: 'response_interrupted',
      ...(interruptReason ? { interruptReason } : {}),
    },
  ],
})

const props = (interruptReason?: 'app-quit') => ({
  session: session(interruptReason),
  onSendMessage: noop,
  onOpenFile: noop,
  onOpenUrl: noop,
  currentModel: 'model',
})

async function mount(interruptReason?: 'app-quit') {
  let result!: ReturnType<typeof render>
  await act(async () => { result = render(h(ChatDisplay, props(interruptReason))) })
  return result
}

afterEach(() => { cleanup(); focused = true })

describe('POO-469 app-quit interrupted marker affordance (N8-A)', () => {
  it('an app-quit marker reads 「让它接着做」 (chat.continueLastRun)', async () => {
    const view = await mount('app-quit')
    const button = view.getByTestId('chat-interrupted-resend')
    expect(button.textContent).toBe('chat.continueLastRun')
  })

  it('a plain interrupted marker keeps 「重新发送」 (chat.resendLastMessage)', async () => {
    const view = await mount(undefined)
    const button = view.getByTestId('chat-interrupted-resend')
    expect(button.textContent).toBe('chat.resendLastMessage')
  })

  it('both markers stay wired to the same retry action', async () => {
    for (const interruptReason of ['app-quit', undefined] as Array<'app-quit' | undefined>) {
      cleanup()
      let sent: string | undefined
      const view = await act(async () => {
        const r = render(h(ChatDisplay, {
          ...props(interruptReason),
          onSendMessage: (content: string) => { sent = content },
        }))
        return r
      })
      const button = view.getByTestId('chat-interrupted-resend')
      await act(async () => { button.click() })
      // The retry re-sends the last user message before the marker.
      expect(sent).toBe('do the thing')
    }
  })
})
