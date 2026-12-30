/** POO-619 r2 review fixes, at the composer level (REAL FreeFormInput,
 * same stub recipe as FreeFormInput.composer-plus.isolated.ts).
 *
 * Proven here:
 *   P1-2 — a ⌘Z (historyUndo) restore frame must NOT be re-transformed:
 *   auto-capitalisation and smart typography skip history* frames (otherwise
 *   ⌘Z loops against the composer forever), while the trigger hooks still
 *   see the restored frame.
 *   P2-1 — a NO-TRIGGER mention result (triggerStart -1, the closed-state
 *   snapshot) writes NOTHING back: the draft survives.
 *   P2-3 — Shift+Tab with a float open is NOT swallowed: its app-level
 *   semantic is the permission/plan tier switch (placeholder copy); plain
 *   Tab still belongs to the float (POO-618 P2-6).
 *
 * Run per-file:
 *   bun test --isolate ./apps/electron/src/renderer/components/app-shell/input/__tests__/FreeFormInput.composer-input-guards.isolated.ts
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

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

// --- The composer's editable stub: renders the REAL value prop, fires the
// real onInput/onKeyDown/onInputChange props, and forwards the ref (same as
// composer-plus; the execCommand paths decline → the composer keeps its
// controlled-write fallback, which is exactly what these assertions read). ---
const stubState = { value: '', caret: 0, focusCount: 0, renderedValue: null as string | null, renderedCaret: null as number | null }
const latestInputProps: { current: Record<string, ((...args: unknown[]) => unknown) | undefined> | null } = { current: null }

const { forwardRef, useImperativeHandle } = await import('react')
const RichTextInputStub = forwardRef((props: Record<string, unknown>, ref) => {
  latestInputProps.current = props as never
  useImperativeHandle(ref, () => ({
    focus: () => { stubState.focusCount++ },
    blur: () => {},
    setSelectionRange: (start: number) => { stubState.caret = start },
    get value() { return (props.value as string) ?? '' },
    get selectionStart() { return stubState.caret },
    getRenderedInput: () => ({
      value: stubState.renderedValue ?? ((props.value as string) ?? ''),
      selectionStart: stubState.renderedCaret ?? stubState.caret,
    }),
    getBoundingClientRect: () => ({ left: 20, top: 600, right: 620, bottom: 660, width: 600, height: 60, x: 20, y: 600, toJSON: () => ({}) }) as unknown as DOMRect,
    getCaretRect: () => ({ left: 40, top: 620, right: 41, bottom: 636, width: 1, height: 16, x: 40, y: 620, toJSON: () => ({}) }) as unknown as DOMRect,
    insertMentionBadge: () => false,
    applyLocalTextEdit: () => false,
    element: null,
  }))
  return createElement('div', {
    'data-testid': 'rich-input-stub',
    tabIndex: 0,
    onKeyDown: (e: KeyboardEvent) => (props.onKeyDown as ((ke: KeyboardEvent) => void) | undefined)?.(e),
  }, (props.value as string) ?? '')
})

mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: RichTextInputStub,
}))

mock.module('@/components/ServerDirectoryBrowser', () => ({ ServerDirectoryBrowser: () => null }))
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: (props: { attachments?: unknown[] }) =>
    createElement('div', { 'data-testid': 'attachment-preview-stub', 'data-count': String(props.attachments?.length ?? 0) }),
}))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('@/components/project-context/ProjectAssetChip', () => ({ ProjectAssetDraftChips: () => null }))

// The @ project-file popover NEVER claims the trigger in this harness — the
// generic inline mention then receives every input frame (P2-3's float and
// the P1-2 hook-feed assertion both ride it).
mock.module('@/components/project-context/AssetMentionPopover', () => ({
  AssetMentionPopover: () => null,
  useAssetMention: () => ({
    isOpen: false,
    handleInputChanged: () => false,
    handleKeyDown: () => false,
    choose: () => {},
    chooseActive: () => {},
    close: () => {},
  }),
}))
mock.module('@/components/ui/EditPopover', () => ({ EditPopover: () => null, getEditConfig: () => null }))
mock.module('@/components/ui/label-icon', () => ({ LabelIcon: () => createElement('span') }))
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ showEscapeOverlay: false }),
  EscapeInterruptProvider: (props: { children?: React.ReactNode }) => props.children ?? null,
}))
mock.module('@/components/app-shell/input/ToolbarStatusSlot', () => ({ ToolbarStatusSlot: () => null }))

// The generic `@` menu: REAL hook, captured float props (isOpen readable
// without rendering the panel).
const mentionMenuModule = await import('@/components/ui/mention-menu')
const capturedMentionProps: { current: Record<string, unknown> | null } = { current: null }
mock.module('@/components/ui/mention-menu', () => ({
  ...mentionMenuModule,
  InlineMentionMenu: (props: Record<string, unknown>) => {
    capturedMentionProps.current = props
    return null
  },
}))

// The `$` skill panel: REAL hook, captured float props — the P2-1 case fires
// the panel's onSelect while the hook sits in its never-opened state
// (triggerStart -1 → the closed-state snapshot).
const skillMenuModule = await import('@/components/ui/skill-mention-menu')
const capturedSkillPanelProps: { current: Record<string, unknown> | null } = { current: null }
mock.module('@/components/ui/skill-mention-menu', () => ({
  ...skillMenuModule,
  InlineSkillMention: (props: Record<string, unknown>) => {
    capturedSkillPanelProps.current = props
    return null
  },
}))

const { TooltipProvider } = await import('@polo-ai/ui')
const { cleanup, fireEvent, render, screen, act } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { getDefaultStore } = await import('jotai')
const { inputSettingsAtom } = await import('@/atoms/app-settings')
const { FreeFormInput } = await import('../FreeFormInput')

const store = getDefaultStore()

const PERSONAL_SKILLS = [
  {
    slug: 'personal-deploy',
    metadata: { name: '个人部署技能', description: '' },
    content: '',
    path: '',
    source: 'workspace' as const,
  },
]

const PICK_SKILL: ProjectCallableSkill = {
  slug: 'release-checklist',
  name: '发布检查清单',
  description: '上线前的检查项核对',
  icon: '🚀',
  source: 'project',
  skillId: 'id-1',
  spaceName: null,
}

interface Handlers {
  submissions: string[]
  inputChanges: string[]
}

function harness(extra: Record<string, unknown> = {}, inputSettings?: { autoCapitalisation?: boolean }): Handlers {
  const handlers: Handlers = { submissions: [], inputChanges: [] }
  // The atom must hold its value BEFORE the first render — handleRichInput
  // closes over the useAtomValue snapshot of the latest rendered tree.
  store.set(inputSettingsAtom, {
    autoCapitalisation: inputSettings?.autoCapitalisation ?? false,
    sendMessageKey: 'enter',
    spellCheck: false,
  })
  const props = {
    currentModel: '',
    projectComposer: true,
    inputValue: stubState.value,
    skills: PERSONAL_SKILLS,
    composerSkills: [PICK_SKILL],
    onSubmit: (message: string) => { handlers.submissions.push(message) },
    onInputChange: (value: string) => { handlers.inputChanges.push(value) },
    ...extra,
  }
  stubState.value = (props.inputValue as string) ?? ''
  stubState.caret = stubState.value.length
  render(
    createElement(TooltipProvider, null,
      createElement(I18nextProvider, { i18n },
        createElement(FreeFormInput, props as never),
      ),
    ),
  )
  return handlers
}

/** The composer's LIVE body text (read off the stub's rendered value). */
function composerValue(): string {
  return (latestInputProps.current?.value as unknown as string) ?? stubState.value
}

/** Types into the composer through the real onInput path (value + caret). */
function typeComposerText(text: string, caret?: number) {
  stubState.value = text
  stubState.caret = caret ?? text.length
  stubState.renderedValue = null
  stubState.renderedCaret = null
  const props = latestInputProps.current
  act(() => {
    // The real editor publishes onChange BEFORE onInput within one input
    // event (handleInput calls them in that order).
    ;(props?.onChange as ((value: string) => void) | undefined)?.(text)
    ;(props?.onInput as ((value: string, caret: number) => void) | undefined)?.(text, stubState.caret)
  })
}

/** Simulates the editor frame a ⌘Z restore fires: the DOM carries the
 * RESTORED text and the input event rides inputType 'historyUndo'. */
function fireHistoryRestore(text: string, caret: number) {
  stubState.value = text
  stubState.caret = caret
  stubState.renderedValue = null
  stubState.renderedCaret = null
  const props = latestInputProps.current
  act(() => {
    ;(props?.onChange as ((value: string) => void) | undefined)?.(text)
    ;(props?.onInput as ((value: string, caret: number, inputType?: string) => void) | undefined)?.(text, caret, 'historyUndo')
  })
}

/** Dispatch a cancelable keydown and return whether the composer swallowed it. */
function keyDownOnEditor(init: KeyboardEventInit): boolean {
  const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
  fireEvent(screen.getByTestId('rich-input-stub'), event)
  return event.defaultPrevented
}

beforeEach(() => {
  document.body.innerHTML = ''
  stubState.value = ''
  stubState.caret = 0
  stubState.focusCount = 0
  stubState.renderedValue = null
  stubState.renderedCaret = null
  latestInputProps.current = null
  capturedMentionProps.current = null
  capturedSkillPanelProps.current = null
  // The REAL generic-@ hook logs and (never here — no basePath) searches
  // through electronAPI when it sees a trigger.
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
    debugLog: () => {},
    searchFiles: async () => [],
  }
  store.set(inputSettingsAtom, { autoCapitalisation: false, sendMessageKey: 'enter', spellCheck: false })
})

afterEach(() => {
  cleanup()
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
})

// ============================================================================
// P1-2 — history frames are not re-transformed (⌘Z must win).
// ============================================================================

describe('P1-2 — historyUndo frames skip auto-capitalize and smart typography', () => {
  it('a restored lowercase draft is NOT re-uppercased', () => {
    harness({}, { autoCapitalisation: true })

    // Typing 'a' capitalizes it (the stub's execCommand path declines → the
    // controlled-write fallback runs, which is what composerValue reads).
    typeComposerText('a')
    expect(composerValue()).toBe('A')

    // ⌘Z restores 'a'. Re-applying the transform would loop against undo.
    fireHistoryRestore('a', 1)
    expect(composerValue()).toBe('a')
  })

  it('a restored "x -> " draft is NOT re-replaced with the arrow', () => {
    harness()
    // The transform triggers on the space that follows the pattern — the
    // typing frame that produced it is 'x -> '.
    typeComposerText('x -> ')
    expect(composerValue()).toBe('x → ')

    // ⌘Z brings back the raw "-> " — the smart-typography skip keeps it.
    fireHistoryRestore('x -> ', 5)
    expect(composerValue()).toBe('x -> ')
  })

  it('the trigger hooks still see the restored frame (hook feed unchanged)', () => {
    harness({}, { autoCapitalisation: true })
    // The @ menu opens on the typed trigger…
    typeComposerText('@per')
    expect(capturedMentionProps.current?.open).toBe(true)
    // …and the ⌘Z-restored (trigger-less) frame CLOSES it: the hooks were fed.
    fireHistoryRestore('hello', 5)
    expect(capturedMentionProps.current?.open).toBe(false)
    // And the transform skip holds for the restored text.
    expect(composerValue()).toBe('hello')
  })
})

// ============================================================================
// P2-1 — a no-trigger mention result writes nothing back.
// ============================================================================

describe('P2-1 — applyMentionInsertion refuses the no-trigger snapshot', () => {
  it('a triggerStart -1 result leaves the draft untouched', () => {
    const handlers = harness({ inputValue: '草稿正文' })
    typeComposerText('草稿正文')
    handlers.inputChanges.length = 0

    // The `$` panel's pick fires while its hook sits in the never-opened
    // state: handleSelect returns the closed-state snapshot
    // { value: '', cursorPosition: 0, triggerStart: -1 }.
    expect(capturedSkillPanelProps.current).toBeTruthy()
    act(() => {
      ;(capturedSkillPanelProps.current!.onSelect as ((skill: ProjectCallableSkill) => void) | undefined)?.(PICK_SKILL)
    })

    // No write-back: the draft was NOT wiped, and no empty value reached the
    // persistence path.
    expect(composerValue()).toBe('草稿正文')
    expect(handlers.inputChanges).toEqual([])
    expect(handlers.submissions).toEqual([])
  })
})

// ============================================================================
// P2-3 — Shift+Tab with a float open belongs to the app-level tier switch.
// ============================================================================

describe('P2-3 — Shift+Tab falls through the float key branches', () => {
  it('the 「+」 panel open: Shift+Tab is not preventDefaulted, plain Tab still is', () => {
    harness()
    typeComposerText('正文')
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-panel')).toBeTruthy()

    // Shift+Tab escapes to the app-level permission/plan tier switch.
    expect(keyDownOnEditor({ key: 'Tab', shiftKey: true })).toBe(false)
    // The panel did not act on it either — it stays open.
    expect(screen.getByTestId('composer-plus-panel')).toBeTruthy()
    // Plain Tab still belongs to the float branch (POO-618 P2-6).
    expect(keyDownOnEditor({ key: 'Tab' })).toBe(true)
  })

  it('the generic @ menu open: Shift+Tab is not preventDefaulted, plain Tab still is', () => {
    harness()
    typeComposerText('@per')
    expect(capturedMentionProps.current?.open).toBe(true)

    expect(keyDownOnEditor({ key: 'Tab', shiftKey: true })).toBe(false)
    // Plain Tab is the menu's row pick — the composer keeps it out of focus
    // traversal (POO-618 P2-6).
    expect(keyDownOnEditor({ key: 'Tab' })).toBe(true)
  })
})
