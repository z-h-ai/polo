/** POO-618 staging CM-06 — ⌘/Ctrl+Enter with the 「+」 panel open must SEND
 * (Q5 定案: the combo is the send shortcut at every moment, every float
 * yields).
 *
 * The real machine (3× reproduced, CM-06 evidence): opening the panel moves
 * FOCUS into it (composer-plus-menu's open effect → panelRef.focus()), so the
 * keydown's target is the panel — the editor's React onKeyDown (the ONLY
 * ⌘Enter send handler) never sees it — and the panel's own
 * useFlatPanelKeyboard passes modifier combos through untouched (its L4
 * guard). The released combo had no receiver: the send evaporated.
 *
 * These cases drive the DOCUMENT-level dispatch (where the key lands when the
 * panel holds focus) — the earlier suites only ever dispatched into the
 * editor stub, which is why the defect slipped through.
 *
 * Run per-file: `bun test --isolate ./apps/electron/src/renderer/components/app-shell/input/__tests__/FreeFormInput.plus-panel-cmd-enter.isolated.ts`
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

// --- The composer's editable stub (same contract as composer-send-close),
// with ONE fidelity upgrade this suite needs: the handle's `element` is the
// LIVE stub div. The real RichTextInputHandle.element is the editable div,
// and the composer's document-level ⌘Enter catch reads it to tell
// editor-path events (stand down — handleKeyDown owns those) from
// panel-focus events (catch and send). A stub exposing null would make that
// guard unreachable and misreport the double-send protection as broken. ---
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

// Out-of-scope surfaces the composer mounts (same set as composer-send-close).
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

const PROMPTS = [{ name: '整理本周周报', description: '把本周会话整理成周报' }]

interface Handlers {
  submissions: Array<{ message: string }>
}

interface HarnessOptions {
  compactMode?: boolean
  submitGate?: () => boolean
}

function harness(extra: HarnessOptions = {}): {
  handlers: Handlers
  unmount: () => void
} {
  const handlers: Handlers = { submissions: [] }
  const electronAPI = { debugLog: () => {} }
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = electronAPI

  const props: Record<string, unknown> = {
    currentModel: '',
    projectComposer: true,
    inputValue: stubState.value,
    onSubmit: (message: string) => { handlers.submissions.push({ message }) },
    promptTemplates: PROMPTS,
    ...extra,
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

const PLUS_PANEL = '[data-testid="composer-plus-panel"]'

async function openPlusPanel() {
  fireEvent.click(screen.getByTestId('composer-plus-button'))
  await waitFor(() => expect(document.querySelector(PLUS_PANEL)).toBeTruthy())
  // The panel's open effect hands focus to the panel (panelRef.focus() after
  // a timeout) — mirror the landed state the real machine showed.
  await act(async () => { await sleep(5) })
  const panel = document.querySelector(PLUS_PANEL) as HTMLElement
  panel.focus()
  return panel
}

/** The key the real machine lost: ⌘Enter dispatched at DOCUMENT level —
 * where it lands while the panel holds the focus. fireEvent creates the
 * event with DIRECT property assignment — happy-dom's KeyboardEvent
 * constructor init is unreliable (modifier keys read back corrupted), and
 * the listener's modifier guard must see the truth. */
function docCmdEnter(modifier: 'meta' | 'ctrl' = 'meta') {
  fireEvent.keyDown(document, { key: 'Enter', ...(modifier === 'meta' ? { metaKey: true } : { ctrlKey: true }) })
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

describe('POO-618 CM-06 — ⌘Enter with the 「+」 panel focused sends (Q5)', () => {
  it('panel open + focus ON the panel: ⌘Enter dispatched at document sends exactly once, closes the panel, clears the draft', async () => {
    const { handlers } = harness()
    typeComposerText('带正文的草稿')
    const panel = await openPlusPanel()
    expect(document.activeElement).toBe(panel)

    docCmdEnter()

    expect(handlers.submissions).toHaveLength(1)
    expect(handlers.submissions[0]?.message).toBe('带正文的草稿')
    // The send closed the float in the same beat (submitMessage's panel sweep).
    await waitFor(() => expect(document.querySelector(PLUS_PANEL)).toBeNull())
    // And the draft cleared with it.
    await waitFor(() => expect(screen.getByTestId('rich-input-stub').textContent).toBe(''))
  })

  it('Ctrl+Enter (Windows/Linux parity) does the same', async () => {
    const { handlers } = harness()
    typeComposerText('带正文的草稿')
    const panel = await openPlusPanel()
    expect(document.activeElement).toBe(panel)

    docCmdEnter('ctrl')

    expect(handlers.submissions).toHaveLength(1)
    await waitFor(() => expect(document.querySelector(PLUS_PANEL)).toBeNull())
  })

  it('submitGate refusal keeps the panel: the document catch does NOT bypass the gate', async () => {
    const { handlers } = harness({ submitGate: () => false })
    typeComposerText('带正文的草稿')
    await openPlusPanel()

    docCmdEnter()

    expect(handlers.submissions).toHaveLength(0)
    await act(async () => { await sleep(20) })
    // The gate refused → the panel stays: the user is still composing.
    expect(document.querySelector(PLUS_PANEL)).toBeTruthy()
  })
})

describe('POO-618 CM-06 — the document catch stands down when the editor owns the event', () => {
  it('⌘Enter dispatched into the focused editor sends exactly ONCE — no document-path double send', async () => {
    const { handlers } = harness()
    typeComposerText('带正文的草稿')
    await openPlusPanel()
    // Back to the editor-owns-the-event shape: focus in the editor, the
    // keydown's target is the editor. handleKeyDown is the ONLY sender here.
    const editor = screen.getByTestId('rich-input-stub')
    editor.focus()
    expect(document.activeElement).toBe(editor)

    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true })
    // Without the stand-down guard this race yields TWO submissions (the
    // document catch fires in capture phase before the editor's handler).
    expect(handlers.submissions).toHaveLength(1)
    await waitFor(() => expect(document.querySelector(PLUS_PANEL)).toBeNull())
  })

  it('plain Enter with the panel focused never sends (the catch is ⌘/Ctrl-scoped)', async () => {
    const { handlers } = harness()
    typeComposerText('带正文的草稿')
    await openPlusPanel()

    fireEvent.keyDown(document, { key: 'Enter' })
    // Whatever the panel's own rule-08 router does with the bare key (it
    // picks the highlighted row and closes), it must NOT be a send.
    expect(handlers.submissions).toHaveLength(0)
  })
})
