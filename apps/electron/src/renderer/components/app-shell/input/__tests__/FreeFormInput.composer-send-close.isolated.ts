/** POO-618 P0-1 / SHF-05 / SHF-06 — the composer-level send-vs-floats
 * contract over the REAL panels (isolated harness, same pattern as
 * FreeFormInput.composer-plus.isolated.ts).
 *
 * P0-1: a send that passes the gate closes every floating panel in the SAME
 * beat as the draft clear — asset popover, generic @, slash, #, $, 「+」
 * (float AND compact drawer). Refused sends (a submitGate rejection) keep
 * the panels.
 *
 * SHF-05: the four panels the earlier suite lacked ($ and 「+」 already lived
 * in FreeFormInput.composer-plus.isolated.ts) — 资料弹层 / 通用 @ / slash / #
 * each yield ⌘Enter to the send.
 *
 * SHF-06: a zero-result `@zzz` query — plain Enter sends the FULL text and
 * the popover leaves the DOM.
 *
 * Run per-file: `bun test --isolate ./apps/electron/src/renderer/components/app-shell/input/__tests__/FreeFormInput.composer-send-close.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
setupI18n()
await i18n.changeLanguage('zh-Hans')

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/javascript,' }))
mock.module('@sentry/electron/renderer', () => new Proxy({}, { get: () => () => {} }))

// --- The composer's editable stub (same contract as composer-plus: the ref
// carries the live value/caret the floats anchor through). ---
const stubState = { value: '', caret: 0, focusCount: 0 }
const latestInputProps: { current: Record<string, ((...args: unknown[]) => unknown) | undefined> | null } = { current: null }

const { forwardRef, useImperativeHandle, useRef } = await import('react')
const RichTextInputStub = forwardRef((props: Record<string, unknown>, ref) => {
  latestInputProps.current = props as never
  const hostRef = useRef<HTMLDivElement | null>(null)
  useImperativeHandle(ref, () => ({
    focus: () => { stubState.focusCount++ },
    blur: () => {},
    setSelectionRange: (start: number) => { stubState.caret = start },
    get value() { return (props.value as string) ?? '' },
    get selectionStart() { return stubState.caret },
    getBoundingClientRect: () => ({ left: 20, top: 600, right: 620, bottom: 660, width: 600, height: 60, x: 20, y: 600, toJSON: () => ({}) }) as unknown as DOMRect,
    getCaretRect: () => ({ left: 40, top: 620, right: 41, bottom: 636, width: 1, height: 16, x: 40, y: 620, toJSON: () => ({}) }) as unknown as DOMRect,
    // POO-618 CM-06: the REAL handle exposes the live editable div — the
    // composer's document-level ⌘Enter catch reads it to stand down for
    // editor-path events. A null here would defeat that guard.
    get element() { return hostRef.current },
  }))
  return createElement('div', {
    ref: hostRef,
    'data-testid': 'rich-input-stub',
    tabIndex: 0,
    onKeyDown: (e: KeyboardEvent) => (props.onKeyDown as ((ke: KeyboardEvent) => void) | undefined)?.(e),
  }, (props.value as string) ?? '')
})

mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: RichTextInputStub,
}))

// Out-of-scope surfaces the composer mounts (same set as composer-plus, but
// WITHOUT the mention-menu / AssetMentionPopover stubs — THIS suite drives
// the real floats).
mock.module('@/components/ServerDirectoryBrowser', () => ({ ServerDirectoryBrowser: () => null }))
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: () => createElement('div', { 'data-testid': 'attachment-preview-stub' }),
}))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('@/components/project-context/ProjectAssetChip', () => ({ ProjectAssetDraftChips: () => null }))
mock.module('@/components/ui/EditPopover', () => ({ EditPopover: () => null, getEditConfig: () => null }))
mock.module('@/components/ui/label-icon', () => ({ LabelIcon: () => createElement('span') }))
mock.module('@/components/ui/skill-avatar', () => ({ SkillAvatar: () => createElement('span') }))
mock.module('@/components/ui/source-avatar', () => ({ SourceAvatar: () => createElement('span') }))
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ showEscapeOverlay: false }),
  EscapeInterruptProvider: (props: { children?: React.ReactNode }) => props.children ?? null,
}))
mock.module('@/components/app-shell/input/ToolbarStatusSlot', () => ({ ToolbarStatusSlot: () => null }))

const { TooltipProvider } = await import('@polo-ai/ui')
const { cleanup, fireEvent, render, screen, waitFor, act } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { FreeFormInput } = await import('../FreeFormInput')

const SKILLS = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: '🚀', source: 'project', skillId: 'id-1', spaceName: null },
]
/** The generic `@` menu's data source rides the `skills` prop (PLUS-08). */
const GENERIC_MENTION_SKILLS = [
  { slug: 'reviewer', metadata: { name: 'Reviewer', description: '' }, content: '', path: '/ws/skills/reviewer', source: 'workspace' as const },
]
const PROMPTS = [{ name: '整理本周周报', description: '把本周会话整理成周报' }]
const LABELS = [{ id: 'bug', name: '缺陷' }]

interface Handlers {
  submissions: Array<{ message: string }>
}

interface HarnessOptions {
  /** Wire the REAL project-asset popover (pcSearchAssets/pcListAssets stand-ins). */
  withProjectAssets?: boolean
  compactMode?: boolean
  submitGate?: () => boolean
  /** SHF-06: drop the generic @ data source so the popover can be rowless. */
  noGenericMentionSource?: boolean
  /** Wire the working-directory badge (desktop Popover / compact drawer). */
  withWorkingDirectory?: boolean
}

function harness(extra: HarnessOptions = {}): {
  handlers: Handlers
  unmount: () => void
  /** Re-renders the SAME instance with (optionally new) props — the listener
   * re-subscription probe rides this. */
  rerender: (extraProps?: Record<string, unknown>) => void
} {
  const handlers: Handlers = { submissions: [] }
  const electronAPI = {
    debugLog: () => {},
    searchFiles: async () => [],
    pcSearchAssets: async (input: { q?: string }) => (
      (input?.q ?? '').includes('需')
        ? { degraded: false, hits: [{ assetId: 'asset-1', version: 3, name: '需求说明.md', tags: [], snippet: null, score: 0.9 }] }
        : { degraded: false, hits: [] }
    ),
    pcListAssets: async () => ({
      assets: [{
        id: 'shelf-1', name: '需求说明.md', uploaderUserId: 'u', uploaderDisplayName: null,
        source: { kind: 'file', note: null }, status: 'active', currentVersion: 3, revision: 3,
        createdAt: '2026-12-30T00:00:00.000Z', updatedAt: '2026-12-30T00:00:00.000Z',
        trashedAt: null, trashExpiresAt: null, deletedById: null,
        current: { version: 3, sizeBytes: 10, mime: 'text/markdown', createdAt: '2026-12-30T00:00:00.000Z', createdById: 'u', createdByName: null, processing: 'indexed', confirmedAt: null, confirmedByUserId: null },
      }],
      canManage: false,
    }),
  }
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = electronAPI

  const props: Record<string, unknown> = {
    currentModel: '',
    projectComposer: true,
    inputValue: stubState.value,
    onSubmit: (message: string) => { handlers.submissions.push({ message }) },
    composerSkills: SKILLS,
    promptTemplates: PROMPTS,
    labels: LABELS,
    skills: GENERIC_MENTION_SKILLS,
    ...extra,
  }
  // SHF-06 needs a ZERO-selectable popover: the generic mention data source
  // rides the `skills` prop and its rows join the asset popover as extra
  // sections — a harness that passes skills would keep a pickable row over
  // the no-result query, so this case must opt OUT explicitly.
  if (extra.noGenericMentionSource) {
    delete props.skills
  }
  if (extra.withProjectAssets) {
    props.projectAssetMention = {
      search: (q: string) => electronAPI.pcSearchAssets({ q }),
      listDefault: () => electronAPI.pcListAssets(),
    }
  }
  if (extra.withWorkingDirectory) {
    props.onWorkingDirectoryChange = (path: string) => { void path }
  }
  stubState.value = ''
  stubState.caret = 0
  const view = render(
    createElement(TooltipProvider, null,
      createElement(I18nextProvider, { i18n },
        createElement(FreeFormInput, props as never),
      ),
    ),
  )
  return {
    handlers,
    unmount: view.unmount,
    rerender: (extraProps?: Record<string, unknown>) => {
      view.rerender(
        createElement(TooltipProvider, null,
          createElement(I18nextProvider, { i18n },
            createElement(FreeFormInput, { ...props, ...extraProps } as never),
          ),
        ),
      )
    },
  }
}

/** Types into the composer through the real onInput path (value + caret). */
function typeComposerText(text: string) {
  stubState.value = text
  stubState.caret = text.length
  const props = latestInputProps.current
  act(() => {
    ;(props?.onInput as ((value: string, caret: number) => void) | undefined)?.(text, stubState.caret)
    ;(props?.onChange as ((value: string) => void) | undefined)?.(text)
  })
}

/** The keyboard send the SHF scenarios use. */
function cmdEnter() {
  fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Enter', metaKey: true })
}

/** One floating panel of each family, identified by its DOM marker. */
const PANELS = {
  asset: '[data-testid="pc-mention-popover"]',
  genericMention: '[data-testid="inline-mention-menu"]',
  slash: '[data-inline-menu]',
  label: '[data-testid="inline-label-menu"]',
  skill: '[data-testid="inline-skill-mention"]',
  plusPanel: '[data-testid="composer-plus-panel"]',
  plusDrawerRow: '[data-testid="composer-plus-upload"]',
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
  document.body.innerHTML = ''
  stubState.value = ''
  stubState.caret = 0
  stubState.focusCount = 0
  latestInputProps.current = null
})

afterEach(() => {
  cleanup()
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
})

describe('POO-618 SHF-05 — the four remaining panels yield ⌘Enter to the send', () => {
  it('⌘Enter with the 资料弹层 open sends the draft and closes the popover', async () => {
    const { handlers } = harness({ withProjectAssets: true })
    // POO-619 COR-02: the asset popover's @ trigger now requires a real
    // trigger position (line start / whitespace / bracket — the SAME gate the
    // generic @ menu always had), so the draft feeds `正文 @` — `正文@`
    // (mid-word) deliberately no longer floats the panel.
    typeComposerText('正文 @')
    await waitFor(() => expect(document.querySelector(PANELS.asset)).toBeTruthy())
    await waitFor(() => expect(document.querySelector('[data-testid="pc-mention-option-shelf-1"]')).toBeTruthy())

    cmdEnter()
    expect(handlers.submissions).toHaveLength(1)
    expect(handlers.submissions[0]?.message).toBe('正文 @')
    // P0-1: the send closed the float in the same beat.
    await waitFor(() => expect(document.querySelector(PANELS.asset)).toBeNull())
  })

  it('⌘Enter with the 通用 @ menu open sends and closes the menu', async () => {
    const { handlers } = harness()
    typeComposerText('请 @rev')
    await waitFor(() => expect(document.querySelector(PANELS.genericMention)).toBeTruthy())

    cmdEnter()
    expect(handlers.submissions).toHaveLength(1)
    expect(handlers.submissions[0]?.message).toBe('请 @rev')
    await waitFor(() => expect(document.querySelector(PANELS.genericMention)).toBeNull())
  })

  it('⌘Enter with the slash panel open sends and closes the panel', async () => {
    const { handlers } = harness()
    typeComposerText('/')
    await waitFor(() => expect(document.querySelector(PANELS.slash)).toBeTruthy())

    cmdEnter()
    expect(handlers.submissions).toHaveLength(1)
    await waitFor(() => expect(document.querySelector(PANELS.slash)).toBeNull())
  })

  it('⌘Enter with the # label menu open sends and closes the menu', async () => {
    const { handlers } = harness()
    typeComposerText('#')
    await waitFor(() => expect(document.querySelector(PANELS.label)).toBeTruthy())

    cmdEnter()
    expect(handlers.submissions).toHaveLength(1)
    await waitFor(() => expect(document.querySelector(PANELS.label)).toBeNull())
  })
})

describe('POO-618 P0-1 — a send closes every floating panel in the same beat', () => {
  it('$ panel: Enter-send closes the panel', async () => {
    const { handlers } = harness()
    typeComposerText('正文 $fb')
    await waitFor(() => expect(document.querySelector(PANELS.skill)).toBeTruthy())
    fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Enter', metaKey: true })
    expect(handlers.submissions).toHaveLength(1)
    await waitFor(() => expect(document.querySelector(PANELS.skill)).toBeNull())
  })

  it('「+」 float and the compact drawer both close on send', async () => {
    const { handlers } = harness()
    typeComposerText('带正文的草稿')
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(document.querySelector(PANELS.plusPanel)).toBeTruthy()
    cmdEnter()
    expect(handlers.submissions).toHaveLength(1)
    await waitFor(() => expect(document.querySelector(PANELS.plusPanel)).toBeNull())
    await waitFor(() => expect(document.querySelector(PANELS.plusDrawerRow)).toBeNull())
  })

  // Compact: only the SEND-YIELD half is asserted — happy-dom has no CSS
  // animation engine, so vaul's drawer never finishes closing and its rows
  // stay mounted (the SAME probed limitation recorded in
  // FreeFormInput.composer-plus.isolated.ts's N2 note). The close itself is
  // submitMessage's `setPlusDrawerOpen(false)` — the same line the desktop
  // float above proves runs on send.
  it('compact mode: ⌘Enter sends while the 「+」 drawer floats', async () => {
    const { handlers } = harness({ compactMode: true })
    typeComposerText('带正文的草稿')
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(document.querySelector(PANELS.plusDrawerRow)).toBeTruthy()
    cmdEnter()
    expect(handlers.submissions).toHaveLength(1)
  })

  it('two floats at once (「+」 panel + 资料弹层) close in ONE send', async () => {
    const { handlers } = harness({ withProjectAssets: true })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(document.querySelector(PANELS.plusPanel)).toBeTruthy()
    typeComposerText('@')
    await waitFor(() => expect(document.querySelector(PANELS.asset)).toBeTruthy())

    cmdEnter()
    expect(handlers.submissions).toHaveLength(1)
    await waitFor(() => {
      expect(document.querySelector(PANELS.asset)).toBeNull()
      expect(document.querySelector(PANELS.plusPanel)).toBeNull()
    })
  })

  it('a REFUSED send (submitGate rejection) keeps the floats open', async () => {
    const { handlers } = harness({ withProjectAssets: true, submitGate: () => false })
    typeComposerText('@')
    await waitFor(() => expect(document.querySelector(PANELS.asset)).toBeTruthy())

    cmdEnter()
    expect(handlers.submissions).toHaveLength(0)
    await act(async () => { await sleep(20) })
    // The gate refused → the popover stays: the user is still composing.
    expect(document.querySelector(PANELS.asset)).toBeTruthy()
  })
})

describe('POO-618 SHF-06 — a zero-result @query: Enter sends the full text', () => {
  it('@zzz no-results face: plain Enter sends the full draft and the popover leaves the DOM', async () => {
    const { handlers } = harness({ withProjectAssets: true, noGenericMentionSource: true })
    typeComposerText('帮我查 @zzz')
    await waitFor(() => expect(document.querySelector(PANELS.asset)).toBeTruthy())
    // The debounced search answers EMPTY → the no-results face (never guide).
    await waitFor(() => expect(document.querySelector('[data-testid="pc-mention-empty"]')).toBeTruthy(), { timeout: 1500 })

    // Enter over zero rows is NOT a pick — it sends the untouched draft.
    fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Enter' })
    expect(handlers.submissions).toHaveLength(1)
    expect(handlers.submissions[0]?.message).toBe('帮我查 @zzz')
    await waitFor(() => expect(document.querySelector(PANELS.asset)).toBeNull())
  })
})

describe('POO-618 P2-5 / SHF-04 — the start face tail raises the working-directory badge', () => {
  it('Enter over the bare-@ start face closes the menu and opens the desktop badge popover', async () => {
    // No generic @ data source → the bare start renders the tail row; the WD
    // badge is wired (no base path → the start face exists).
    const { handlers } = harness({ noGenericMentionSource: true, withWorkingDirectory: true })
    typeComposerText('@')
    await waitFor(() => expect(document.querySelector('[data-testid="inline-mention-set-working-dir"]')).toBeTruthy())

    // Plain Enter belongs to the tail row (selectableTail): the composer
    // routes it, the menu closes, the controlled signal opens the badge.
    fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Enter' })
    await waitFor(() => expect(document.querySelector(PANELS.genericMention)).toBeNull())
    // The badge's Radix trigger flipped open (the ONLY popover in this mount).
    const trigger = document.querySelector('[aria-haspopup="dialog"]')
    expect(trigger).toBeTruthy()
    expect(trigger!.getAttribute('aria-expanded')).toBe('true')
    // And the tail did NOT steal the send — nothing was submitted.
    expect(handlers.submissions).toHaveLength(0)
  })
})

// ============================================================================
// POO-618 review round 2
// ============================================================================

describe('POO-618 review r2 — composer key router & subscription stability', () => {
  // P2-6 — the zero-row Tab guard (FreeFormInput inlineMention.isOpen
  // branch): a Tab with the menu open NEVER reaches the browser's focus
  // move. Regression shape: zero-result query (no rows, no tail) — exactly
  // the state that used to fall through the router and blur the draft.
  it('Tab over a zero-result @query is preventDefault-ed: the menu stays, nothing sends', async () => {
    const { handlers } = harness({ noGenericMentionSource: true })
    typeComposerText('正文 @zzz')
    await waitFor(() => expect(document.querySelector(PANELS.genericMention)).toBeTruthy())

    // fireEvent returns false when a handler called preventDefault.
    const defaulted = fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Tab' })
    expect(defaulted).toBe(false)
    // Tab is neither a close nor a send: the no-results face STAYS.
    expect(document.querySelector(PANELS.genericMention)).toBeTruthy()
    expect(handlers.submissions).toHaveLength(0)
  })

  // Review r2 — submitMessage consumes the five STABLE close callbacks, so
  // unrelated re-renders (a focus flip) keep its identity and the
  // craft:submit-input window listener is subscribed exactly once.
  it('unrelated re-renders do not re-subscribe the craft:submit-input listener', () => {
    let addCalls = 0
    let removeCalls = 0
    const realAdd = window.addEventListener.bind(window)
    const realRemove = window.removeEventListener.bind(window)
    window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'craft:submit-input') addCalls += 1
      return realAdd(type, listener, options)
    }) as typeof window.addEventListener
    window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === 'craft:submit-input') removeCalls += 1
      return realRemove(type, listener, options)
    }) as typeof window.removeEventListener

    try {
      const { handlers, rerender } = harness()
      expect(addCalls).toBe(1)

      // Parent-driven re-renders with fresh identities on props that do not
      // feed the submit path (the focus-flip shape): subscribe count stays.
      act(() => { rerender({ onFocusChange: () => {} }) })
      act(() => { rerender({ disabled: undefined }) })
      expect(addCalls).toBe(1)
      expect(removeCalls).toBe(0)

      // And the single subscription still works end to end.
      typeComposerText('带正文的草稿')
      act(() => { window.dispatchEvent(new CustomEvent('craft:submit-input', { detail: {} })) })
      expect(handlers.submissions).toHaveLength(1)
    } finally {
      window.addEventListener = realAdd
      window.removeEventListener = realRemove
    }
  })
})
