/**
 * POO-421 B2 (rule 05/06) — static siblings stay still during pure text
 * streaming, and still re-render when something that matters changes.
 *
 * Part 1 mounts the REAL ChatDisplay (same recipe as
 * ChatDisplay.stream-render-count.isolated.ts) with a render-counting probe
 * standing in for the memoized ChatInputZone: across 200 pure text deltas the
 * `inputProps` object keeps its identity and the probe renders 0 times;
 * processing start, processing end and an attachment change each produce a
 * NEW inputProps and exactly one probe render.
 *
 * Part 2 mounts the REAL memoized ChatInputZone and the REAL memoized
 * ProjectFileLibrary with a spy child each (a memoized parent that bails out
 * cannot render its children): identical-props re-renders produce 0 spy
 * renders, a changed prop produces exactly one.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/app-shell/__tests__/ChatDisplay.static-siblings.isolated.ts`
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

// --- TurnCard's own boundaries (same recipe as stream-render-count) ---------
const stableTranslate = (key: string) => key
let markdownEpoch = 0
const CountingMarkdown = ({ children }: { children?: React.ReactNode }) =>
  h('div', { 'data-testid': 'mock-markdown', 'data-epoch': String(++markdownEpoch) }, children)
mock.module('../../../../../../../packages/ui/src/components/markdown/index.ts', () => ({
  Markdown: CountingMarkdown,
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

// --- ChatDisplay's own boundaries (same recipe as stream-render-count) ------
mock.module('@/lib/perf', () => ({
  rendererPerf: { startSessionSwitch: () => {}, markSessionSwitch: () => {}, endSessionSwitch: () => {} },
}))
mock.module('@/context/AppShellContext', () => ({ useAppShellContext: () => ({ isFocusedPanel: true, onCreateSession: async () => { throw new Error('not used') } }), useOptionalAppShellContext: () => null }))
mock.module('@/context/ProductSpaceContext', () => ({ useOptionalProductSpaceContext: () => null }))
mock.module('@/contexts/NavigationContext', () => ({ useNavigation: () => ({ navigate: noop }) }))
mock.module('@/hooks/keyboard', () => ({ useFocusZone: () => ({ zoneRef: { current: null }, isFocused: false }) }))
mock.module('@/hooks/useTheme', () => ({ useTheme: () => ({ isDark: false }) }))
// STABLE identities: the real hook returns atom-backed arrays and useCallback
// handlers; a fresh object per call here would defeat the very guarantee the
// test asserts (killTask/backgroundTasks are inputProps-adjacent deps).
const stableBackgroundTasksApi = { tasks: [] as unknown[], addTask: noop, updateTaskProgress: noop, removeTask: noop, killTask: noop }
mock.module('@/hooks/useBackgroundTasks', () => ({ useBackgroundTasks: () => stableBackgroundTasksApi }))
const stableExpandedTurns = new Set<string>()
const stableExpandedActivityGroups: Record<string, unknown> = {}
mock.module('@/hooks/useTurnCardExpansion', () => ({
  useTurnCardExpansion: () => ({ expandedTurns: stableExpandedTurns, toggleTurn: noop, expandedActivityGroups: stableExpandedActivityGroups, setExpandedActivityGroups: noop }),
}))
mock.module('@/hooks/useUserMessageRecap', () => ({ useUserMessageRecap: () => ({ visible: false, reveal: noop }) }))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: ({ viewportRef, children }: any) => h('div', { ref: viewportRef, 'data-testid': 'viewport' }, h('div', null, children)) }))
mock.module('@/components/markdown', () => ({ Markdown: () => null, StreamingMarkdown: () => null, CollapsibleMarkdownProvider: ({ children }: any) => children }))
mock.module('@/components/chat/AuthRequestCard', () => ({ MemoizedAuthRequestCard: () => null }))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))

// Stable composer-directory stubs: the real hooks would work too (their atom
// fields are stable), but stubbing keeps the harness boundaries tight and the
// run fast.
const stableCallableSkillsStub = { skills: [], loadFailed: false, reload: noop }
const stablePromptsStub = { prompts: [], canReview: false, loadFailed: false, reload: noop }
mock.module('@/atoms/projectCallableSkills', () => ({ useProjectCallableSkills: () => stableCallableSkillsStub }))
mock.module('@/atoms/projectPrompts', () => ({ useProjectPrompts: () => stablePromptsStub }))

// --- Part 2 boundaries: the real ChatInputZone / ProjectFileLibrary chains
// load their children at module level; stub the heavy leaves so neither the
// '@polo-ai/ui' barrel nor data hooks load. The SPIES double as render probes.
const stubModule = (specifier: string, names: string[]) => {
  const module: Record<string, unknown> = {}
  for (const name of names) module[name] = () => null
  mock.module(specifier, () => module)
}
mock.module('@/components/app-shell/ActiveOptionBadges', () => ({
  ActiveOptionBadges: () => null,
  PermissionModeDropdown: () => null,
  SessionInfoButton: () => null,
  StateBadge: () => null,
  resolveSessionStateBadge: () => null,
}))
mock.module('@/components/app-shell/GoalStrip', () => ({ GoalStrip: () => null }))
stubModule('@/components/project-context/AssetRow', ['AssetRow'])
stubModule('@/components/project-context/AssetUploadDialog', ['AssetUploadDialog', 'projectContextUploadErrorKey'])
stubModule('@/components/project-context/AssetReplaceDialog', ['AssetReplaceDialog'])
stubModule('@/components/project-context/AssetVersionsPopover', ['AssetVersionsPopover'])
stubModule('@/components/project-context/ProjectAssetPreviewOverlay', ['ProjectAssetPreviewOverlay'])
stubModule('@/components/project-context/ProjectCapabilityNotice', ['ProjectCapabilityNotice'])
stubModule('@/components/project-context/ProjectTrashView', ['ProjectTrashView'])
stubModule('@/components/project-context/FactDetailPanel', ['FactDetailPanel'])
stubModule('@/components/project-context/FactListItem', ['FactListItem'])
stubModule('@/components/project-context/ProjectFactsTrashSection', ['ProjectFactsTrashSection'])

// --- The input-zone probe: counts renders and inputProps identity flips -----
let inputZoneRenders = 0
let lastObservedInputProps: unknown = null
let inputPropsIdentityChanges = 0
// The probe MUST be memoized like the real ChatInputZone: a memoized probe
// that bails out is exactly the guarantee under test (0 renders across the
// storm ⇒ every prop — `inputProps` included — kept its identity, because a
// shallow-equal pass on an object prop can only hold for the SAME reference).
const ProbeInputZone = React.memo(function ProbeInputZone(props: { inputProps?: unknown }) {
  inputZoneRenders += 1
  if (lastObservedInputProps !== null && props.inputProps !== lastObservedInputProps) {
    inputPropsIdentityChanges += 1
  }
  lastObservedInputProps = props.inputProps
  return h('div', { 'data-testid': 'composer' })
})
mock.module('@/components/app-shell/input', () => ({ ChatInputZone: ProbeInputZone }))

// --- The real memoized TurnCard, mounted as-is ------------------------------
const { TurnCard: RealTurnCard } = await import('../../../../../../../packages/ui/src/components/chat/TurnCard')
const turnUtils = await import('../../../../../../../packages/ui/src/components/chat/turn-utils')
const layout = await import('../../../../../../../packages/ui/src/lib/layout')
// POO-420 moved InputErrorBoundary onto `@/lib/error-reporting`, whose load
// path imports `loadChunkWithFreshUrl`/`pickChunkExport` from '@polo-ai/ui';
// ChatDisplay pulls the composer's boundary in, so the mock must carry the
// two helpers (real ones — LazyBoundary only depends on react/react-i18next/cn).
const lazyBoundary = await import('../../../../../../../packages/ui/src/components/lazy/LazyBoundary')
// v0.88.0 合并：第三例懒加载的 ProjectFileLibrary → ProjectFileViewer 从桶里
// 引文件分类导出——桩缺了就在 case 内炸 SyntaxError（整桶替换的代价）。
const fileClassification = await import('../../../../../../../packages/ui/src/lib/file-classification')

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

/** Frozen prop bag: the REAL callers (AppShell/ChatPage) pass identity-stable
 * handlers, and the inputProps memo deps include some of them — a fresh noop
 * per rerender would defeat the very guarantee under test. */
const stableDisplayProps = Object.freeze({
  onSendMessage: noop,
  onOpenFile: noop,
  onOpenUrl: noop,
  onOpenSourceUrl: noop,
  onOpenProjectAsset: noop,
  onOpenProjectEntry: noop,
  currentModel: 'model',
})

const HISTORY_TURNS = 4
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

const streamStart = Date.now()
function withSessionFields(session: Session, content: string, isProcessing: boolean, isStreaming: boolean): Session {
  const messages = session.messages.map((message, index) => index === session.messages.length - 1
    ? { ...message, content, timestamp: streamStart, isStreaming }
    : message)
  return { ...session, messages, isProcessing }
}

afterEach(cleanup)

describe('POO-421 B2 — static siblings during a pure text-delta storm', () => {
  it('200 pure text deltas: inputProps identity holds and the input zone renders 0 times; start/end/attachment each render it once', async () => {
    const session = baseSession()
    let view: ReturnType<typeof render>
    await act(async () => { view = render(h(ChatDisplay, { session, ...stableDisplayProps })) })
    const mountedView = view!

    expect(inputZoneRenders).toBe(1)

    // Phase 1 — processing starts (delta 1 flips isProcessing): the composer
    // MUST re-render exactly once for the new inputProps.
    let streamedContent = 'answer 3'
    await act(async () => {
      mountedView.rerender(h(ChatDisplay, {
        session: withSessionFields(session, streamedContent, true, true),
        ...stableDisplayProps,
      }))
    })
    expect(inputZoneRenders).toBe(2)
    expect(inputPropsIdentityChanges).toBe(1)

    // Phase 2 — the pure text-delta storm (deltas 2..200): the composer and
    // its inputProps must not move at all.
    for (let delta = 2; delta <= 200; delta++) {
      streamedContent = `${streamedContent} word${delta}`
      const next = withSessionFields(session, streamedContent, true, true)
      await act(async () => {
        mountedView.rerender(h(ChatDisplay, { session: next, ...stableDisplayProps }))
      })
    }
    expect(inputZoneRenders).toBe(2)
    expect(inputPropsIdentityChanges).toBe(1)

    // Phase 3 — processing ends: exactly one re-render.
    const finished = withSessionFields(session, streamedContent, false, false)
    await act(async () => {
      mountedView.rerender(h(ChatDisplay, { session: finished, ...stableDisplayProps }))
    })
    expect(inputZoneRenders).toBe(3)
    expect(inputPropsIdentityChanges).toBe(2)

    // Phase 4 — an attachment change: exactly one re-render with fresh props.
    await act(async () => {
      mountedView.rerender(h(ChatDisplay, {
        session: finished,
        ...stableDisplayProps,
        attachmentsValue: [{ id: 'att-1', name: 'spec.md', size: 10, type: 'text/markdown' }] as never[],
      }))
    })
    expect(inputZoneRenders).toBe(4)
    expect(inputPropsIdentityChanges).toBe(3)
  })
})

// ============================================================================
// Part 2 — direct memo checks on the REAL memoized components.
// ============================================================================

describe('POO-421 B2 — memoized ChatInputZone / ProjectFileLibrary bail out on identical props', () => {
  it('ChatInputZone: identical-props rerender renders the composer 0 times; a changed inputProps renders once', async () => {
    let inputContainerRenders = 0
    mock.module('@/components/app-shell/input/InputContainer', () => ({
      InputContainer: () => {
        inputContainerRenders += 1
        return h('div', { 'data-testid': 'input-container' })
      },
    }))
    const { ChatInputZone } = await import('../input/ChatInputZone')

    const inputProps = { inputValue: 'draft', onInputChange: noop } as never
    const zoneProps = {
      sessionId: 's-memo',
      showOptionBadges: false,
      inputProps,
    }
    let view: ReturnType<typeof render>
    await act(async () => { view = render(h(ChatInputZone as never, zoneProps as never)) })
    const mountedView = view!
    expect(inputContainerRenders).toBe(1)

    // Identical props (the same objects): the memo bails the whole zone out.
    await act(async () => { mountedView.rerender(h(ChatInputZone as never, zoneProps as never)) })
    expect(inputContainerRenders).toBe(1)

    // A changed inputProps re-renders exactly once.
    await act(async () => {
      mountedView.rerender(h(ChatInputZone as never, { ...zoneProps, inputProps: { inputValue: 'draft 2', onInputChange: noop } } as never))
    })
    expect(inputContainerRenders).toBe(2)
  })

  it('ProjectFileLibrary: identical-props rerender renders the library 0 times; a changed prop renders once', async () => {
    // The library's data hooks and heavy children are stubbed; the filter bar
    // is the spy: a memoized parent that bails out cannot render its children.
    // POO-456 收一层后，常态视图的筛选是内联 chip 行，ProjectLibraryFilterBar
    // 只在「已归档」视图渲染——计数探针换成顶栏常驻的搜索输入框（@/components/ui/input）。
    let filterBarRenders = 0
    mock.module('@/components/project-context/ProjectLibraryFilterBar', () => ({
      ProjectLibraryFilterBar: () => {
        filterBarRenders += 1
        return h('div', { 'data-testid': 'filter-bar' })
      },
      PROJECT_LIBRARY_CHIP_IDLE: '',
      PROJECT_LIBRARY_CHIP_SELECTED: '',
    }))
    let inputRenders = 0
    mock.module('@/components/ui/input', () => ({
      Input: (props: Record<string, unknown>) => {
        inputRenders += 1
        return h('input', { ...props, 'data-testid': 'library-search' })
      },
    }))
    const stableFilters = { q: '', status: 'all', factSource: null }
    const stubLibrary = {
      capabilities: null,
      capabilityState: 'idle',
      assets: [],
      loading: false,
      errorKey: null,
      hasMore: false,
      loadingMore: false,
      filters: stableFilters,
      debouncedQ: '',
      setFilters: noop,
      view: 'active',
      setView: noop,
      trashAssets: [],
      trashLoading: false,
      trashErrorKey: null,
      trashHasMore: false,
      trashLoadingMore: false,
      refresh: noop,
      loadMore: noop,
      loadMoreTrash: noop,
      timedOutIds: new Set<string>(),
      prepDeadlineFloors: new Map<string, number>(),
      recheckAsset: noop,
      upsertAsset: noop,
      removeAsset: noop,
      refreshTrash: noop,
      upsertTrashAsset: noop,
      removeTrashAsset: noop,
      isDegraded: false,
      isValidating: false,
      validatingSince: null,
      staleError: null,
    }
    mock.module('@/components/project-context/useProjectAssets', () => ({
      useProjectAssets: () => stubLibrary,
      isPcCapabilityBlocked: (state: unknown) => state === 'unauthorized' || state === 'no_storage' || state === 'pc_unavailable' || state === 'signing_in',
      isPcError: () => false,
      projectContextErrorKey: () => 'projectContext.errors.generic',
      refetchProjectCapabilities: async () => null,
    }))
    const stubFacts = {
      items: [],
      loading: false,
      loadingMore: false,
      isValidating: false,
      validatingSince: null,
      isDegraded: false,
      staleError: null,
      hasMore: false,
      errorKey: null,
      q: '',
      setQ: noop,
      refresh: noop,
      loadMore: noop,
      view: 'active',
      setView: noop,
      emptyTitle: '',
      emptyHint: '',
      noMatchesTitle: '',
      noMatchesHint: '',
      archivedEmptyTitle: '',
      archivedEmptyHint: '',
      newEntry: '',
    }
    mock.module('@/components/project-context/useProjectFacts', () => ({
      useProjectFacts: () => stubFacts,
      factsErrorKey: () => 'projectContext.facts.error',
    }))
    mock.module('@/context/DismissibleLayerContext', () => ({
      useRegisterDismissibleLayer: () => {},
      DismissibleLayerProvider: ({ children }: any) => children,
    }))

    const { ProjectFileLibrary } = await import('../../project-context/ProjectFileLibrary')
    const scope = { workspaceId: 'ws', productSpaceId: 'ps', projectId: 'p1' }
    const libraryProps = {
      scope,
      active: false,
      sessionId: 's-memo',
    }
    let view: ReturnType<typeof render>
    await act(async () => { view = render(h(ProjectFileLibrary as never, libraryProps as never)) })
    const mountedView = view!
    expect(inputRenders).toBeGreaterThanOrEqual(1)
    const rendersAtMount = inputRenders

    // Identical props: the memo bails the library out — the spy stays put.
    await act(async () => { mountedView.rerender(h(ProjectFileLibrary as never, libraryProps as never)) })
    expect(inputRenders).toBe(rendersAtMount)

    // A changed prop re-renders the library (the highlight jump effect may
    // legitimately add a state-update render on top, so >= 1).
    await act(async () => {
      mountedView.rerender(h(ProjectFileLibrary as never, { ...libraryProps, highlightAssetId: 'a-1' } as never))
    })
    expect(inputRenders).toBeGreaterThan(rendersAtMount)
    const rendersAfterChange = inputRenders

    // And a follow-up rerender with THOSE props again freezes it again.
    await act(async () => {
      mountedView.rerender(h(ProjectFileLibrary as never, { ...libraryProps, highlightAssetId: 'a-1' } as never))
    })
    expect(inputRenders).toBe(rendersAfterChange)
  })
})
