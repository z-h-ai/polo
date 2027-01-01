/** POO-269 UI-2b (D14/PSP-06): the composer scope wall for a PERSONAL project
 * session.
 *
 * A session bound to the committed PERSONAL space that carries a project
 * binding gets the SAME scope wall as an enterprise space session — the
 * composer drops the working-directory picker, the data-source picker and the
 * personal skill/source sections (sources/skills emptied, callbacks cut) and
 * gains the project composer presentation with @ 项目文件 (projectAssetMention).
 * A project-less personal session keeps its personal add-ons untouched, and
 * the enterprise wall is unchanged.
 *
 * Harness pattern follows ChatDisplay.jump-to-latest.isolated.ts: ChatDisplay
 * mounts for real, the heavy ChatInputZone boundary is a stub that CAPTURES
 * inputProps so the wiring is asserted directly. Run alone to keep module
 * mocks isolated. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement as h } from 'react'
import type { Session } from '../../../../shared/types'

GlobalRegistrator.register()
const { render, cleanup, act } = await import('@testing-library/react')

const noop = () => {}
globalThis.ResizeObserver = class ResizeObserverStub {
  observe() {} unobserve() {} disconnect() {}
} as unknown as typeof ResizeObserver
window.electronAPI = {
  getSendMessageKey: async () => 'enter',
  readPreferences: async () => ({ content: '{}' }),
  pcSearchAssets: async () => [],
} as unknown as typeof window.electronAPI
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-Hans' } }) }))
mock.module('@/lib/perf', () => ({
  rendererPerf: { startSessionSwitch: () => {}, markSessionSwitch: () => {}, endSessionSwitch: () => {} },
}))
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: true }) }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: noop }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => ({ tasks: [], killTask: noop }) }))
mock.module('@/hooks/useTurnCardExpansion', () => ({ useTurnCardExpansion: () => ({ expandedTurns: new Set(), toggleTurn: noop, expandedActivityGroups: {}, setExpandedActivityGroups: noop }) }))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: true, reveal: noop }) }))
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
  Spinner: noop, parseReadResult: noop, parseBashResult: noop, parseGrepResult: noop,
  parseGlobResult: noop, extractOverlayData: noop, extractOverlayCards: noop,
  ActivityCardsOverlay: noop, CodePreviewOverlay: noop, MultiDiffPreviewOverlay: noop,
  TerminalPreviewOverlay: noop, GenericOverlay: noop, JSONPreviewOverlay: noop,
  DocumentFormattedMarkdownOverlay: noop, detectLanguage: noop,
  getAnnotationNoteText: noop, isAnnotationFollowUpSent: noop,
  extractAnnotationSelectedText: noop, normalizeFollowUpText: noop,
}))

/** The captured inputProps of the LAST ChatInputZone mount — the composer
 * wiring under test. */
let lastInputProps: Record<string, unknown> | null = null
mock.module('@/components/app-shell/input', () => ({
  ChatInputZone: (props: any) => {
    lastInputProps = (props?.inputProps ?? null) as Record<string, unknown> | null
    return h('div', { 'data-testid': 'composer-stub' })
  },
}))

/** Mutable ProductSpaceContext stub — each test pins the space kind. */
const productSpaceStub: {
  accountId: string
  activeProductSpaceId: string | null
  activeProductSpace: { kind: string; id: string; name: string } | null
} = {
  accountId: 'account-1',
  activeProductSpaceId: 'space-1',
  activeProductSpace: { kind: 'personal', id: 'space-1', name: '我的空间' },
}
mock.module('@/context/ProductSpaceContext', () => ({
  ProductSpaceProvider: ({ children }: any) => children ?? null,
  useProductSpaceContext: () => productSpaceStub,
  useOptionalProductSpaceContext: () => productSpaceStub,
}))

const { ChatDisplay } = await import('../ChatDisplay')

const baseSession = (over: Partial<Session> = {}): Session => ({
  id: 'psp-session',
  workspaceId: 'ws-1',
  workspaceName: '我的工作区',
  name: '竞品定价调研',
  lastMessageAt: 1,
  isProcessing: false,
  messages: [{ id: 'm1', timestamp: 1, role: 'user', content: '第一句' }],
  productSpaceId: 'space-1',
  projectId: 'pj-1',
  ...over,
} as unknown as Session)

const displayProps = (session: Session | null) => ({
  session,
  onSendMessage: noop,
  onOpenFile: noop,
  onOpenUrl: noop,
  currentModel: 'model',
  // The pc:@ mention search is addressed with this workspace leg.
  workspaceId: 'ws-1',
  sources: [{ slug: 'personal-notes', name: '个人笔记' }] as unknown[],
  onSourcesChange: noop,
  skills: [{ id: 'skill-1', name: '个人技能' }] as unknown[],
  workingDirectory: '/Users/me/notes',
  onWorkingDirectoryChange: noop,
})

async function mount(session: Session | null) {
  lastInputProps = null
  let result!: ReturnType<typeof render>
  // The harness feeds a minimal literal; the full ChatDisplayProps surface is
  // not what is under test here (same looseness as the jump-to-latest shim).
  await act(async () => { result = render(h(ChatDisplay, displayProps(session) as never)) })
  return result
}

beforeEach(() => {
  productSpaceStub.activeProductSpaceId = 'space-1'
  productSpaceStub.activeProductSpace = { kind: 'personal', id: 'space-1', name: '我的空间' }
})

afterEach(cleanup)

describe('ChatDisplay 个人项目会话的输入框范围墙 (POO-269 UI-2b, D14)', () => {
  it('个人项目会话：无工作目录、无数据源、无个人技能分组（回调被切断）；项目作曲器与 @ 项目文件可用', async () => {
    await mount(baseSession())

    expect(lastInputProps).toBeTruthy()
    // The scope wall — same face as an enterprise project session.
    expect(lastInputProps!.sources).toEqual([])
    expect(lastInputProps!.onSourcesChange).toBeUndefined()
    expect(lastInputProps!.skills).toEqual([])
    expect(lastInputProps!.workingDirectory).toBeUndefined()
    expect(lastInputProps!.onWorkingDirectoryChange).toBeUndefined()
    // The project surface: composer presentation + @ 项目文件 mention wired.
    expect(lastInputProps!.projectComposer).toBe(true)
    const mention = lastInputProps!.projectAssetMention as { search: (q: string) => Promise<unknown[]> } | undefined
    expect(typeof mention?.search).toBe('function')
  })

  it('无项目绑定的个人会话不受影响：个人数据源、技能与工作目录照传', async () => {
    await mount(baseSession({ projectId: undefined, projectContext: undefined } as Partial<Session> as Session))

    expect(lastInputProps).toBeTruthy()
    expect((lastInputProps!.sources as unknown[]).length).toBe(1)
    expect(typeof lastInputProps!.onSourcesChange).toBe('function')
    expect((lastInputProps!.skills as unknown[]).length).toBe(1)
    expect(lastInputProps!.workingDirectory).toBe('/Users/me/notes')
    expect(typeof lastInputProps!.onWorkingDirectoryChange).toBe('function')
    expect(lastInputProps!.projectComposer).toBeFalsy()
    expect(lastInputProps!.projectAssetMention).toBeUndefined()
  })

  it('企业项目会话同夹具对照：范围墙与 @ 项目文件保持原形态', async () => {
    productSpaceStub.activeProductSpace = { kind: 'enterprise', id: 'space-1', name: '交付协作空间' }
    await mount(baseSession())

    expect(lastInputProps).toBeTruthy()
    expect(lastInputProps!.sources).toEqual([])
    expect(lastInputProps!.onSourcesChange).toBeUndefined()
    expect(lastInputProps!.skills).toEqual([])
    expect(lastInputProps!.workingDirectory).toBeUndefined()
    expect(lastInputProps!.onWorkingDirectoryChange).toBeUndefined()
    expect(lastInputProps!.projectComposer).toBe(true)
    expect(typeof (lastInputProps!.projectAssetMention as { search?: unknown })?.search).toBe('function')
  })
})
