/** POO-305 D2 (CMD-03) — send-time expansion at the CONVERSATION INPUT entry,
 * driven through the REAL ChatDisplay's handleSubmit (isolated harness, same
 * skeleton as ChatDisplay.personal-project-scope.isolated.ts).
 *
 * Proven here: a message-leading `/名称 参数` expands into the prompt body
 * (the STORED user message), a non-matching name goes out verbatim, a
 * mid-message `/xxx` is untouched, and a NON-project session never expands.
 * The landing-page entry (ProjectConversationEmptyState.handleFirstSend) runs
 * the SAME pure function against the same shared atom — its end-to-end proof
 * stays with the card's real-device acceptance (CMD-03). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement as h } from 'react'
import type { Session } from '../../../../shared/types'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

const sent: Array<{ message: string }> = []

const PROMPT_NAME = '整理本周周报'
window.electronAPI = {
  readPreferences: async () => ({ content: '{}' }),
  pcSearchAssets: async () => [],
  ppromptList: async () => ({
    contractVersion: 1,
    projectId: 'prj_11111111-1111-4111-8111-111111111111',
    revision: 'a'.repeat(64),
    canReview: false,
    prompts: [{
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      projectId: 'prj_11111111-1111-4111-8111-111111111111',
      name: PROMPT_NAME,
      description: '把本周会话与文件整理成周报',
      body: '请整理本周会话与文件成周报。重点：$ARGUMENTS',
      checksum: 'a'.repeat(64),
      version: 1,
      createdByAccountId: '22222222-2222-4222-8222-222222222222',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
      canDirectEdit: true,
      canDelete: true,
      pendingProposalCount: 0,
    }],
  }),
} as unknown as typeof window.electronAPI

mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-Hans' } }) }))
mock.module('@/lib/perf', () => ({
  rendererPerf: { startSessionSwitch: () => {}, markSessionSwitch: () => {}, endSessionSwitch: () => {} },
}))
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: true }) }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: () => {} }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], killTask: () => {} }) }))
mock.module('@/hooks/useTurnCardExpansion', () => ({ useTurnCardExpansion: () => ({ expandedTurns: new Set(), toggleTurn: () => {}, expandedActivityGroups: {}, setExpandedActivityGroups: () => {} }) }))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: true, reveal: () => {} }) }))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: ({ viewportRef, children }: any) => h('div', { ref: viewportRef, 'data-testid': 'viewport' }, h('div', null, children)) }))
mock.module('@/components/markdown', () => ({ Markdown: () => null, StreamingMarkdown: () => null, CollapsibleMarkdownProvider: ({ children }: any) => children }))
mock.module('@/components/chat/AuthRequestCard', () => ({ MemoizedAuthRequestCard: () => null }))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('motion/react', () => ({
  AnimatePresence: ({ children }: any) => children,
  motion: { div: ({ children, ...props }: any) => h('div', props, children), span: ({ children }: any) => h('span', null, children) },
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
  Spinner: () => null, parseReadResult: () => null, parseBashResult: () => null, parseGrepResult: () => null,
  parseGlobResult: () => null, extractOverlayData: () => null, extractOverlayCards: () => null,
  ActivityCardsOverlay: () => null, CodePreviewOverlay: () => null, MultiDiffPreviewOverlay: () => null,
  TerminalPreviewOverlay: () => null, GenericOverlay: () => null, JSONPreviewOverlay: () => null,
  DocumentFormattedMarkdownOverlay: () => null, detectLanguage: () => null,
  getAnnotationNoteText: () => null, isAnnotationFollowUpSent: () => false,
  extractAnnotationSelectedText: () => null, normalizeFollowUpText: (v: string) => v,
}))

/** The captured inputProps of the LAST ChatInputZone mount — the composer
 * wiring under test (inputProps.onSubmit IS ChatDisplay.handleSubmit). */
let lastInputProps: Record<string, unknown> | null = null
mock.module('@/components/app-shell/input', () => ({
  ChatInputZone: (props: any) => {
    lastInputProps = (props?.inputProps ?? null) as Record<string, unknown> | null
    return h('div', { 'data-testid': 'composer-stub' })
  },
}))

/** Mutable ProductSpaceContext stub — the expansion gate reads the session's
 * committed project bindings, the stub keeps the space fence consistent. */
const productSpaceStub: {
  accountId: string
  activeProductSpaceId: string | null
  activeProductSpace: { kind: string; id: string; name: string } | null
} = {
  accountId: 'account-1',
  activeProductSpaceId: 'space-1',
  activeProductSpace: { kind: 'enterprise', id: 'space-1', name: '团队空间' },
}
mock.module('@/context/ProductSpaceContext', () => ({
  ProductSpaceProvider: ({ children }: any) => children ?? null,
  useProductSpaceContext: () => productSpaceStub,
  useOptionalProductSpaceContext: () => productSpaceStub,
}))

const { ChatDisplay } = await import('../ChatDisplay')
const { expandPromptInvocation } = await import('@/lib/project-prompts')
const { cleanup, act } = await import('@testing-library/react')

const baseSession = (over: Partial<Session> = {}): Session => ({
  id: 'ppx-session',
  workspaceId: 'ws-1',
  workspaceName: '团队工作区',
  name: '周报会话',
  lastMessageAt: 1,
  isProcessing: false,
  messages: [{ id: 'm1', timestamp: 1, role: 'user', content: '第一句' }],
  productSpaceId: 'space-1',
  projectId: 'prj_11111111-1111-4111-8111-111111111111',
  ...over,
} as unknown as Session)

const displayProps = (session: Session | null) => ({
  session,
  onSendMessage: (message: string) => { sent.push({ message }) },
  onOpenFile: () => {},
  onOpenUrl: () => {},
  currentModel: 'model',
  workspaceId: 'ws-1',
  sources: [] as unknown[],
  onSourcesChange: () => {},
  skills: [] as unknown[],
})

async function mount(session: Session | null) {
  lastInputProps = null
  sent.length = 0
  const { render } = await import('@testing-library/react')
  await act(async () => { render(h(ChatDisplay, displayProps(session) as never)) })
}

beforeEach(() => {
  sent.length = 0
  productSpaceStub.activeProductSpaceId = 'space-1'
  productSpaceStub.activeProductSpace = { kind: 'enterprise', id: 'space-1', name: '团队空间' }
})

afterEach(cleanup)

describe('ChatDisplay 发送入口的 /名称 展开 (POO-305 D2, CMD-03)', () => {
  it('entry 1: `/名称 参数` expands into the prompt body before onSendMessage', async () => {
    await mount(baseSession())
    expect(lastInputProps).toBeTruthy()
    await act(async () => {
      ;(lastInputProps!.onSubmit as (m: string) => void)('/整理本周周报 重点写风险')
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.message).toBe('请整理本周会话与文件成周报。重点：重点写风险')
  })

  it('a non-matching name goes out verbatim', async () => {
    await mount(baseSession())
    await act(async () => {
      ;(lastInputProps!.onSubmit as (m: string) => void)('/整理下周周报 重点写风险')
    })
    expect(sent[0]!.message).toBe('/整理下周周报 重点写风险')
  })

  it('a mid-message `/xxx` is untouched', async () => {
    await mount(baseSession())
    await act(async () => {
      ;(lastInputProps!.onSubmit as (m: string) => void)('看看 /整理本周周报 怎么用')
    })
    expect(sent[0]!.message).toBe('看看 /整理本周周报 怎么用')
  })

  it('a NON-project session never expands (isProjectSession gate)', async () => {
    await mount(baseSession({ productSpaceId: undefined, projectId: undefined }))
    // The pure function itself expands; the SEND path must not.
    expect(expandPromptInvocation('/整理本周周报 x', [{ name: PROMPT_NAME, body: 'B $ARGUMENTS' }])).toBe('B x')
    await act(async () => {
      ;(lastInputProps!.onSubmit as (m: string) => void)('/整理本周周报 x')
    })
    expect(sent[0]!.message).toBe('/整理本周周报 x')
  })
})
