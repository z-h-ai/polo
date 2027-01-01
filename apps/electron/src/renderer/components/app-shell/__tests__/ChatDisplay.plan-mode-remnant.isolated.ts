/** POO-567 review P1-3 — the declined plan-mode-request trail classification.
 * Real ChatDisplay; layout/IPC and heavy leaf views replaced at their
 * boundaries (same harness as ChatDisplay.app-quit-interrupted.isolated.ts).
 * Three surfaces must classify ALIKE by the machine-readable statusType
 * plan_mode_declined — the realtime info record, the restart-path
 * continuation USER message, and (negatively) ordinary messages that merely
 * resemble it. Run alone to keep module mocks isolated. */
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'
import type { Session } from '../../../../shared/types'

GlobalRegistrator.register()
const { render, cleanup, act } = await import('@testing-library/react')

const noop = () => {}

// Deterministic translation: every key echoes itself, so the remnant copy
// assertion can tell the divider from ordinary bubbles.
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
  UserMessageBubble: ({ content }: any) => h('div', { 'data-testid': 'user-bubble' }, content),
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

const noopProps = {
  onSendMessage: noop,
  onOpenFile: noop,
  onOpenUrl: noop,
  currentModel: 'model',
}

function sessionWith(messages: Session['messages']): Session {
  return {
    id: 'a', workspaceId: 'ws', workspaceName: 'Test workspace', name: 'a', lastMessageAt: 1, isProcessing: false,
    messages,
  }
}

async function mount(messages: Session['messages']) {
  let result!: ReturnType<typeof render>
  await act(async () => { result = render(h(ChatDisplay, { session: sessionWith(messages), ...noopProps })) })
  return result
}

afterEach(() => { cleanup(); focused = true })

describe('POO-567 review P1-3 — declined plan-mode trail classification', () => {
  it('the realtime info record (generated id + statusType) renders the remnant divider, not a bubble', async () => {
    const view = await mount([
      { id: 'u-1', timestamp: 1, role: 'user', content: 'refactor the thing' },
      // Live-event shape: the renderer-generated id from handleInfo — the
      // old id-prefix rule could never have matched this on arrival.
      { id: 'msg-live-1', timestamp: 2, role: 'info', content: 'execute continuation copy', statusType: 'plan_mode_declined' },
    ] as Session['messages'])
    expect(view.getByTestId('plan-mode-request-remnant')).not.toBeNull()
    expect(view.getByTestId('plan-mode-request-remnant').textContent).toContain('plan.request.executeRemnant')
    // The trail copy must NOT surface as an info bubble.
    expect(view.container.textContent).not.toContain('execute continuation copy')
  })

  it('the restart-path continuation USER message renders the same divider, not a chat bubble', async () => {
    const view = await mount([
      { id: 'u-0', timestamp: 1, role: 'user', content: 'refactor the thing' },
      { id: 'msg-cont-1', timestamp: 2, role: 'user', content: 'execute continuation copy', statusType: 'plan_mode_declined' },
    ] as Session['messages'])
    expect(view.getByTestId('plan-mode-request-remnant')).not.toBeNull()
    // The ordinary earlier user message still bubbles; the trail one does not.
    const bubbles = view.getAllByTestId('user-bubble')
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0]!.textContent).toBe('refactor the thing')
    expect(view.container.textContent).not.toContain('execute continuation copy')
  })

  it('ordinary messages never classify into the trail (no content/prefix matching)', async () => {
    const view = await mount([
      // The legacy id prefix alone (a pre-statusType record) no longer qualifies.
      { id: 'plan-mode-execute-171-abc', timestamp: 1, role: 'info', content: 'legacy record', },
      { id: 'u-1', timestamp: 2, role: 'user', content: 'plan.request.executeRemnant copy as text' },
      { id: 'i-2', timestamp: 3, role: 'info', content: 'some other note', statusType: 'compaction_complete' },
    ] as Session['messages'])
    expect(view.queryByTestId('plan-mode-request-remnant')).toBeNull()
  })
})
