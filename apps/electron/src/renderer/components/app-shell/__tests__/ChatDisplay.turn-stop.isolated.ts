/** POO-479 unit 4: the processing status lines localize from the machine
 * statusType (compacting / continuing) and the turn-stop notes render the
 * chat.turnStop.* copy with the「重新发送」affordance on no_response /
 * compaction_failed. Same harness pattern as ChatDisplay.thinking-indicator
 * (isolated render, module mocks). Run alone to keep module mocks isolated.
 * POO-481 U7: the plan info rows join — plan_paused「继续」, the
 * planRemaining second line, the plan_completed fold with the trace lines,
 * and the verifying status line; sessions without plan fields keep the old
 * rows byte-for-byte (regression block at the bottom). */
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

// POO-481 U7: the shell context is mutable so each test can wire (or omit)
// onPlanResume — the「继续」affordance renders only when the host provides it.
const shellOverrides: Record<string, any> = {}

// Deterministic translation: the POO-479 keys carry DISTINGUISHABLE zh copy
// so assertions can tell the phases apart; every other key echoes itself.
mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (key === 'chat.processing.compacting') return '正在整理之前的对话…'
      if (key === 'chat.processing.continuing') return '正在接着写…'
      if (key === 'chat.processing.verifying') return '正在核对是否都做到了…'
      if (key === 'chat.turnStop.incomplete') return '这部分没写完，先停了。你回一句，它就接着做。'
      if (key === 'chat.turnStop.stalled') return '助手长时间没有响应，先停了。你回一句，它就接着做。'
      if (key === 'chat.turnStop.noResponse') return '这条消息没有得到回应。'
      if (key === 'chat.turnStop.compactionFailed') return '之前的对话没能整理完，这条消息还没发出去。'
      if (key === 'chat.turnStop.planNoProgress') return '连续两轮没有进展，先停了。你回一句，它就接着做。'
      if (key === 'chat.plan.remaining') return `还剩 ${opts?.count} 步没做`
      if (key === 'chat.plan.resumeMessage') return '继续'
      if (key === 'chat.plan.trace.compact.before') return `整理对话 · 第 ${opts?.n} 步开始前`
      if (key === 'chat.plan.trace.compact.during') return `整理对话 · 第 ${opts?.n} 步进行中`
      if (key === 'chat.plan.trace.compact.after') return `整理对话 · 第 ${opts?.n} 步完成后`
      if (key === 'chat.plan.trace.continue.after') return `自动续写 · 第 ${opts?.n} 步完成后`
      if (key === 'chat.plan.trace.continue.during') return `自动续写 · 第 ${opts?.n} 步进行中`
      if (key === 'chat.plan.trace.nudge.after') return `自动继续 · 第 ${opts?.n} 步完成后`
      if (key === 'chat.plan.trace.nudge.during') return `自动继续 · 第 ${opts?.n} 步进行中`
      if (key === 'chat.plan.trace.verifyFailed') return `核对 · 有 ${opts?.count} 步没做到，已重新打开`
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
  useAppShellContext: () => ({ isFocusedPanel: true, ...shellOverrides }),
  useOptionalAppShellContext: () => ({ isFocusedPanel: true, ...shellOverrides }),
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
afterEach(() => {
  cleanup()
  for (const key of Object.keys(shellOverrides)) delete shellOverrides[key]
})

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

  it('verifying phase renders the localized copy (POO-481 U7)', async () => {
    const now = Date.now()
    await act(async () => {
      render(h(ProcessingIndicator, {
        startTime: now - 15_000,
        statusMessage: 'Verifying whether everything was done...',
        statusType: 'verifying',
      }))
    })
    expect(text()).toContain('正在核对是否都做到了…')
    // The raw English string never reaches the user (spec 3.6).
    expect(text()).not.toContain('Verifying whether everything was done')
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

// ---------------------------------------------------------------------------
// POO-481 U7 — the plan info rows (plan §9).
// ---------------------------------------------------------------------------

/** A plan_paused marker session (the Stop button's marker shape, U4). */
function planSession(messages: any[]): any {
  return {
    id: 's-plan',
    workspaceId: 'ws',
    workspaceName: 'Test workspace',
    name: 'plan session',
    lastMessageAt: 1,
    isProcessing: false,
    messages,
  }
}

const planPausedMarker = {
  id: 'paused-1', timestamp: 3, role: 'info',
  content: '已暂停 · 还有 3 步没做',
  statusType: 'plan_paused',
  planRemaining: 3,
}

describe('POO-481 plan_paused marker (plan §9)', () => {
  it('renders the marker copy AND a「继续」button that fires onPlanResume (not awaited)', async () => {
    const resumed: string[] = []
    shellOverrides.onPlanResume = (sessionId: string) => { resumed.push(sessionId) }
    const session = planSession([
      { id: 'u1', timestamp: 1, role: 'user', content: 'build the thing' },
      { id: 'a1', timestamp: 2, role: 'assistant', content: 'partial progress' },
      planPausedMarker,
    ])
    const view = await act(async () => render(h(ChatDisplay, chatProps(session))))
    // The stored marker copy (main-process localization fallback) — never a
    // re-render of a different phase.
    expect(text()).toContain('已暂停 · 还有 3 步没做')
    const button = view.getByTestId('chat-plan-continue') as HTMLButtonElement
    expect(button.textContent).toBe('继续')
    expect(button.disabled).toBe(false)
    fireEvent.click(button)
    expect(resumed).toEqual(['s-plan'])
  })

  it('a user message AFTER the marker keeps the button visible but disabled', async () => {
    let resumed = 0
    shellOverrides.onPlanResume = () => { resumed += 1 }
    const session = planSession([
      { id: 'u1', timestamp: 1, role: 'user', content: 'build the thing' },
      { id: 'a1', timestamp: 2, role: 'assistant', content: 'partial progress' },
      planPausedMarker,
      { id: 'u2', timestamp: 4, role: 'user', content: '先别做了' },
    ])
    const view = await act(async () => render(h(ChatDisplay, chatProps(session))))
    const button = view.getByTestId('chat-plan-continue') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(resumed).toBe(0)
  })

  it('the button flips clickable → disabled when a user message lands after the initial render (memo comparator)', async () => {
    let resumed = 0
    shellOverrides.onPlanResume = () => { resumed += 1 }
    const markerOnly = planSession([
      { id: 'u1', timestamp: 1, role: 'user', content: 'build the thing' },
      { id: 'a1', timestamp: 2, role: 'assistant', content: 'partial progress' },
      planPausedMarker,
    ])
    const view = await act(async () => render(h(ChatDisplay, chatProps(markerOnly))))
    const button = view.getByTestId('chat-plan-continue') as HTMLButtonElement
    expect(button.disabled).toBe(false)
    // The user's reply lands AFTER the marker was on screen (the transcript
    // moved past it) — the planResumeDisabled flip must re-render the bubble
    // through the memo comparator, not get swallowed by it.
    const withReply = planSession([
      ...markerOnly.messages,
      { id: 'u2', timestamp: 4, role: 'user', content: '先别做了' },
    ])
    await act(async () => view.rerender(h(ChatDisplay, chatProps(withReply))))
    const flipped = view.getByTestId('chat-plan-continue') as HTMLButtonElement
    expect(flipped.disabled).toBe(true)
    fireEvent.click(flipped)
    expect(resumed).toBe(0)
  })

  it('the app-quit backfill marker (interruptReason ride-along) renders「继续」and never「重新发送」', async () => {
    let resumed = 0
    shellOverrides.onPlanResume = () => { resumed += 1 }
    const session = planSession([
      { id: 'u1', timestamp: 1, role: 'user', content: 'build the thing' },
      { id: 'a1', timestamp: 2, role: 'assistant', content: 'partial progress' },
      // The quit backfill keeps interruptReason 'app-quit' for bookkeeping
      // (SessionManager interrupted-sessions sweep) — the marker is still a
      // plan_paused one, so the「继续」affordance wins and the interrupted
      // marker's「重新发送」must not ride the reason.
      { ...planPausedMarker, interruptReason: 'app-quit' as const },
    ])
    const view = await act(async () => render(h(ChatDisplay, chatProps(session))))
    expect(text()).toContain('已暂停 · 还有 3 步没做')
    const button = view.getByTestId('chat-plan-continue') as HTMLButtonElement
    expect(button.textContent).toBe('继续')
    expect(view.queryByTestId('chat-interrupted-resend')).toBeNull()
    fireEvent.click(button)
    expect(resumed).toBe(1)
  })

  it('a host without onPlanResume renders the marker without the affordance', async () => {
    const session = planSession([
      { id: 'u1', timestamp: 1, role: 'user', content: 'build the thing' },
      { id: 'a1', timestamp: 2, role: 'assistant', content: 'partial progress' },
      planPausedMarker,
    ])
    const view = await act(async () => render(h(ChatDisplay, chatProps(session))))
    expect(text()).toContain('已暂停 · 还有 3 步没做')
    expect(view.queryByTestId('chat-plan-continue')).toBeNull()
  })
})

describe('POO-481 turn-stop notes with planRemaining (plan §9)', () => {
  it('plan_no_progress renders the note AND the chat.plan.remaining second line', async () => {
    const session = turnStopSession('plan_no_progress')
    session.messages[2].planRemaining = 3
    const view = await act(async () => render(h(ChatDisplay, chatProps(session))))
    expect(text()).toContain('连续两轮没有进展，先停了。你回一句，它就接着做。')
    const secondLine = view.getByTestId('chat-plan-remaining')
    expect(secondLine.textContent).toBe('还剩 3 步没做')
    // The plan_no_progress note never carries the resend affordance.
    expect(view.queryByTestId('chat-interrupted-resend')).toBeNull()
  })

  it('no_response keeps the resend affordance alongside the second line', async () => {
    const session = turnStopSession('no_response')
    session.messages[2].planRemaining = 1
    const view = await act(async () => render(h(ChatDisplay, chatProps(session))))
    expect(view.getByTestId('chat-plan-remaining').textContent).toBe('还剩 1 步没做')
    expect(view.getByTestId('chat-interrupted-resend')).not.toBeNull()
  })

  it('a note WITHOUT planRemaining keeps the single-line row (no plan DOM)', async () => {
    const view = await act(async () => render(h(ChatDisplay, chatProps(turnStopSession('turn_incomplete')))))
    expect(text()).toContain('这部分没写完，先停了。你回一句，它就接着做。')
    expect(view.queryByTestId('chat-plan-remaining')).toBeNull()
  })

  it('planRemaining ≤ 0 does not render the second line', async () => {
    const session = turnStopSession('plan_no_progress')
    session.messages[2].planRemaining = 0
    const view = await act(async () => render(h(ChatDisplay, chatProps(session))))
    expect(text()).toContain('连续两轮没有进展，先停了。你回一句，它就接着做。')
    expect(view.queryByTestId('chat-plan-remaining')).toBeNull()
  })
})

describe('POO-481 plan_completed fold (plan §9)', () => {
  const planDoneSession = () => planSession([
    { id: 'u1', timestamp: 1, role: 'user', content: 'ship it' },
    { id: 'a1', timestamp: 2, role: 'assistant', content: 'all done' },
    {
      id: 'done-1', timestamp: 3, role: 'info',
      content: '已完成 4 步',
      statusType: 'plan_completed',
      planSummary: {
        total: 4,
        items: [
          { content: '第一步：搭建骨架', status: 'completed' },
          { content: '第二步：填内容', status: 'completed' },
          { content: '第三步：核对', status: 'completed' },
          { content: '第四步：收尾', status: 'completed' },
        ],
        // The four trace shapes of plan §9 — done≥1 → .after, done=0 →
        // .during, compact pre → .before (n=done+1), compact mid → the
        // shared rule; verify_failed reads the row's failedCount when it has
        // one (the redo round may grow the list) and falls back to
        // total − done on rows written before the field existed.
        trace: [
          { kind: 'continue', done: 2 },
          { kind: 'nudge', done: 0 },
          { kind: 'compact', phase: 'pre', done: 3 },
          { kind: 'compact', phase: 'mid', done: 0 },
          { kind: 'verify_failed', done: 2 },
          { kind: 'verify_failed', done: 4, failedCount: 1 },
        ],
      },
    },
  ])

  it('renders the one-line fold, collapsed by default', async () => {
    const view = await act(async () => render(h(ChatDisplay, chatProps(planDoneSession()))))
    const row = view.getByTestId('chat-plan-done')
    expect(row.textContent).toContain('已完成 4 步')
    // Folded: no items, no trace rows.
    expect(view.queryByTestId('chat-plan-done-details')).toBeNull()
    expect(text()).not.toContain('第一步：搭建骨架')
  })

  it('expands to the finished list (completed steps struck through) and the trace lines', async () => {
    const view = await act(async () => {
      const v = render(h(ChatDisplay, chatProps(planDoneSession())))
      return v
    })
    fireEvent.click(view.getByTestId('chat-plan-done'))
    await act(async () => { await Promise.resolve() })
    const details = view.getByTestId('chat-plan-done-details')
    expect(details).not.toBeNull()
    // The finished steps render (each carries the completed strikethrough).
    const struck = Array.from(details.querySelectorAll('.line-through'))
    expect(struck.map(el => el.textContent)).toEqual([
      '第一步：搭建骨架', '第二步：填内容', '第三步：核对', '第四步：收尾',
    ])
    // The trace lines — the four shapes pinned by plan §9.
    expect(details.textContent).toContain('自动续写 · 第 2 步完成后')   // done≥1 → .after n=done
    expect(details.textContent).toContain('自动继续 · 第 1 步进行中')   // done=0 → .during n=1
    expect(details.textContent).toContain('整理对话 · 第 4 步开始前')   // compact pre → .before n=done+1
    expect(details.textContent).toContain('整理对话 · 第 1 步进行中')   // compact mid done=0 → .during n=1
    expect(details.textContent).toContain('核对 · 有 2 步没做到，已重新打开') // verify_failed without failedCount: total−done fallback
    // verify_failed WITH failedCount: the row's own count wins — here the
    // redo round grew the list back to full (done=total) and the old
    // total−done estimate would have read「0 步没做到」instead of「1 步」.
    expect(details.textContent).toContain('核对 · 有 1 步没做到，已重新打开')
    expect(details.textContent).not.toContain('有 0 步没做到')
    expect(details.textContent).not.toContain('chat.plan.trace')
  })
})

describe('POO-481 regression: sessions WITHOUT plan fields keep the old rows', () => {
  it('a plain info message renders its stored content and none of the plan DOM', async () => {
    const session = planSession([
      { id: 'u1', timestamp: 1, role: 'user', content: 'hello' },
      { id: 'a1', timestamp: 2, role: 'assistant', content: 'hi' },
      { id: 'note-plain', timestamp: 3, role: 'info', content: '[plain stored notice]' },
    ])
    const view = await act(async () => render(h(ChatDisplay, chatProps(session))))
    expect(text()).toContain('[plain stored notice]')
    expect(view.queryByTestId('chat-plan-continue')).toBeNull()
    expect(view.queryByTestId('chat-plan-remaining')).toBeNull()
    expect(view.queryByTestId('chat-plan-done')).toBeNull()
    expect(view.queryByTestId('chat-plan-done-details')).toBeNull()
  })

  it('the four original turn-stop notes (no planRemaining) render without plan DOM', async () => {
    for (const statusType of ['no_response', 'turn_incomplete', 'turn_stalled', 'compaction_failed']) {
      const view = await act(async () => render(h(ChatDisplay, chatProps(turnStopSession(statusType)))))
      expect(view.queryByTestId('chat-plan-remaining')).toBeNull()
      expect(view.queryByTestId('chat-plan-continue')).toBeNull()
      expect(view.queryByTestId('chat-plan-done')).toBeNull()
      cleanup()
    }
  })
})
