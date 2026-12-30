/** POO-620 PSH-01 — the composer input and its floats form ONE screen-reader
 * unit: the editor div carries `aria-controls` → the open float's listbox id
 * and `aria-activedescendant` → the highlighted row's DOM id, so a screen
 * reader follows the highlight while the caret stays in the input. The three
 * composer floats (generic @ / project assets / #) report through
 * onActiveOptionChange; the wiring is proven here at the composer level with
 * the REAL InlineMentionMenu / InlineLabelMenu rendered (same stub recipe as
 * FreeFormInput.composer-input-guards.isolated.ts — only the editor is a
 * stub, so the aria props are readable).
 *
 * DOM semantic assertions (the CDP accessibility snapshot is the live-acceptance
 * counterpart): the reported option id must resolve to a real
 * `[role="option"][aria-selected="true"]` inside the `#id[role="listbox"]`.
 *
 * Run per-file:
 *   bun test --isolate ./apps/electron/src/renderer/components/app-shell/input/__tests__/FreeFormInput.aria-wiring.isolated.ts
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

// --- The composer's editable stub: renders the REAL value prop and forwards
// the ref; every prop FreeFormInput spreads onto the editor (aria-controls /
// aria-activedescendant included) is captured for assertion. ---
const stubState = { value: '', caret: 0 }
const latestInputProps: { current: Record<string, unknown> | null } = { current: null }

const { forwardRef, useImperativeHandle } = await import('react')
const RichTextInputStub = forwardRef((props: Record<string, unknown>, ref) => {
  latestInputProps.current = props as never
  useImperativeHandle(ref, () => ({
    focus: () => {},
    blur: () => {},
    setSelectionRange: (start: number) => { stubState.caret = start },
    get value() { return (props.value as string) ?? '' },
    get selectionStart() { return stubState.caret },
    getRenderedInput: () => ({ value: (props.value as string) ?? '', selectionStart: stubState.caret }),
    getBoundingClientRect: () => ({ left: 20, top: 600, right: 620, bottom: 660, width: 600, height: 60, x: 20, y: 600, toJSON: () => ({}) }) as unknown as DOMRect,
    getCaretRect: () => null,
    insertMentionBadge: () => false,
    applyLocalTextEdit: () => false,
    element: null,
  }))
  return createElement('div', {
    'data-testid': 'rich-input-stub',
    tabIndex: 0,
  }, (props.value as string) ?? '')
})

mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: RichTextInputStub,
}))

mock.module('@/components/ServerDirectoryBrowser', () => ({ ServerDirectoryBrowser: () => null }))
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: () => createElement('div'),
}))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('@/components/project-context/ProjectAssetChip', () => ({ ProjectAssetDraftChips: () => null }))

// The @ project-asset popover is covered at its own level
// (AssetMentionPopover.isolated.ts); here it never claims the trigger so the
// generic inline mention owns every input frame.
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
// The @ rows' avatars (same stub the menu's own trigger-isolated file uses).
mock.module('@/components/ui/skill-avatar', () => ({
  SkillAvatar: () => createElement('span'),
}))
mock.module('@/components/ui/source-avatar', () => ({
  SourceAvatar: () => createElement('span'),
}))
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ showEscapeOverlay: false }),
  EscapeInterruptProvider: (props: { children?: React.ReactNode }) => props.children ?? null,
}))
mock.module('@/components/app-shell/input/ToolbarStatusSlot', () => ({ ToolbarStatusSlot: () => null }))

// The `$` skill panel: captured (not under test here).
const skillMenuModule = await import('@/components/ui/skill-mention-menu')
mock.module('@/components/ui/skill-mention-menu', () => ({
  ...skillMenuModule,
  InlineSkillMention: () => null,
}))

// InlineMentionMenu / InlineLabelMenu stay REAL — their FlatPanel DOM is one
// half of the semantic chain under test.

const { TooltipProvider } = await import('@polo-ai/ui')
const { cleanup, fireEvent, render, screen, act } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { getDefaultStore } = await import('jotai')
const { inputSettingsAtom } = await import('@/atoms/app-settings')
const { FreeFormInput } = await import('../FreeFormInput')

const store = getDefaultStore()

const SKILLS = [
  {
    slug: 'personal-deploy',
    metadata: { name: '个人部署技能', description: '' },
    content: '',
    path: '',
    source: 'workspace' as const,
  },
  {
    slug: 'project-helper',
    metadata: { name: '项目助手技能', description: '' },
    content: '',
    path: '',
    source: 'workspace' as const,
  },
]

const LABELS = [
  { id: 'bug', name: 'Bug' },
  { id: 'frontend', name: '前端' },
]

function harness(extra: Record<string, unknown> = {}) {
  store.set(inputSettingsAtom, {
    autoCapitalisation: false,
    sendMessageKey: 'enter',
    spellCheck: false,
  })
  const props = {
    currentModel: '',
    projectComposer: true,
    inputValue: stubState.value,
    skills: SKILLS,
    labels: LABELS,
    onSubmit: () => {},
    onInputChange: () => {},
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
}

/** Types into the composer through the real onInput path (value + caret). */
function typeComposerText(text: string) {
  stubState.value = text
  stubState.caret = text.length
  const props = latestInputProps.current
  act(() => {
    ;(props?.onChange as ((value: string) => void) | undefined)?.(text)
    ;(props?.onInput as ((value: string, caret: number) => void) | undefined)?.(text, stubState.caret)
  })
}

function ariaControls(): string | undefined {
  return latestInputProps.current?.['aria-controls'] as string | undefined
}

function ariaActiveDescendant(): string | undefined {
  return latestInputProps.current?.['aria-activedescendant'] as string | undefined
}

/** The DOM half of the chain: the reported id must resolve to the listbox's
 * highlighted option row. */
function expectActiveRow(listId: string, optionId: string | undefined) {
  const list = document.getElementById(listId)
  expect(list).toBeTruthy()
  expect(list!.getAttribute('role')).toBe('listbox')
  if (optionId === undefined) return
  const row = document.getElementById(optionId)
  expect(row).toBeTruthy()
  expect(row!.getAttribute('role')).toBe('option')
  expect(row!.getAttribute('aria-selected')).toBe('true')
}

beforeEach(() => {
  document.body.innerHTML = ''
  stubState.value = ''
  stubState.caret = 0
  latestInputProps.current = null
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

describe('PSH-01 — the editor points at the open @ menu and its highlighted row', () => {
  it('opening the @ menu wires aria-controls + aria-activedescendant to real rows', () => {
    harness()
    typeComposerText('@p')

    // The real menu is open with two matching skill rows.
    expect(screen.getByTestId('inline-mention-menu')).toBeTruthy()
    expect(document.getElementById('composer-mention-list')).toBeTruthy()

    expect(ariaControls()).toBe('composer-mention-list')
    expect(ariaActiveDescendant()).toBe('composer-mention-list-opt-0')
    expectActiveRow('composer-mention-list', ariaActiveDescendant())

    // ↑↓ moves the highlight; the editor's descendant pointer follows and the
    // newly reported row is the one carrying aria-selected="true".
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect(ariaActiveDescendant()).toBe('composer-mention-list-opt-1')
    expectActiveRow('composer-mention-list', ariaActiveDescendant())
    expect(document.getElementById('composer-mention-list-opt-0')!.getAttribute('aria-selected')).toBe('false')
  })

  it('closing the @ menu clears both attributes (no dangling descendant)', () => {
    harness()
    typeComposerText('@p')
    expect(ariaActiveDescendant()).toBe('composer-mention-list-opt-0')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('inline-mention-menu')).toBeNull()
    expect(ariaControls()).toBeUndefined()
    expect(ariaActiveDescendant()).toBeUndefined()
  })

  it('a zero-row face (no match) reports null — no descendant points at a missing row', () => {
    harness()
    typeComposerText('@zzz')
    // The no-results face renders (status row, no options)…
    expect(screen.getByTestId('inline-mention-menu')).toBeTruthy()
    expect(document.getElementById('composer-mention-list-opt-0')).toBeNull()
    // …so the editor carries NO activedescendant.
    expect(ariaControls()).toBeUndefined()
    expect(ariaActiveDescendant()).toBeUndefined()
  })
})

describe('PSH-01 — the editor points at the open # menu', () => {
  it('opening the # menu wires aria-controls + aria-activedescendant to real rows', () => {
    harness()
    typeComposerText('#')

    expect(screen.getByTestId('inline-label-menu')).toBeTruthy()
    expect(ariaControls()).toBe('composer-label-list')
    expect(ariaActiveDescendant()).toBe('composer-label-list-opt-0')
    expectActiveRow('composer-label-list', ariaActiveDescendant())

    fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect(ariaActiveDescendant()).toBe('composer-label-list-opt-1')
    expectActiveRow('composer-label-list', ariaActiveDescendant())

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(ariaControls()).toBeUndefined()
    expect(ariaActiveDescendant()).toBeUndefined()
  })
})
