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

    // The real menu is open with two matching skill rows. The list id is
    // instance-suffixed (POO-620 审查 P3-1) — the composer prefix stays stable.
    expect(screen.getByTestId('inline-mention-menu')).toBeTruthy()
    expect(ariaControls()).toMatch(/^composer-mention-list/)

    expect(ariaActiveDescendant()).toBe(`${ariaControls()}-opt-0`)
    expectActiveRow(ariaControls()!, ariaActiveDescendant())

    // ↑↓ moves the highlight; the editor's descendant pointer follows and the
    // newly reported row is the one carrying aria-selected="true".
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect(ariaActiveDescendant()).toBe(`${ariaControls()}-opt-1`)
    expectActiveRow(ariaControls()!, ariaActiveDescendant())
    expect(document.getElementById(`${ariaControls()}-opt-0`)!.getAttribute('aria-selected')).toBe('false')
  })

  it('closing the @ menu clears both attributes (no dangling descendant)', () => {
    harness()
    typeComposerText('@p')
    expect(ariaActiveDescendant()).toBe(`${ariaControls()}-opt-0`)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('inline-mention-menu')).toBeNull()
    expect(ariaControls()).toBeUndefined()
    expect(ariaActiveDescendant()).toBeUndefined()
  })

  // POO-620 审查 P3-3 — a zero-row face is still an OPEN listbox: it keeps the
  // editor's aria-controls (the screen reader knows the list is there) and
  // drops only the descendant (nothing may point at a missing row).
  it('a zero-row face (no match) keeps aria-controls, drops only the descendant', () => {
    harness()
    typeComposerText('@zzz')
    // The no-results face renders (status row, no options)…
    expect(screen.getByTestId('inline-mention-menu')).toBeTruthy()
    expect(document.getElementById(`${ariaControls()}-opt-0`)).toBeNull()
    // …so the editor keeps pointing at the open list but carries NO
    // activedescendant.
    expect(ariaControls()).toMatch(/^composer-mention-list/)
    expect(ariaActiveDescendant()).toBeUndefined()
  })
})

describe('PSH-01 — the editor points at the open # menu', () => {
  it('opening the # menu wires aria-controls + aria-activedescendant to real rows', () => {
    harness()
    typeComposerText('#')

    expect(screen.getByTestId('inline-label-menu')).toBeTruthy()
    expect(ariaControls()).toMatch(/^composer-label-list/)
    expect(ariaActiveDescendant()).toBe(`${ariaControls()}-opt-0`)
    expectActiveRow(ariaControls()!, ariaActiveDescendant())

    fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect(ariaActiveDescendant()).toBe(`${ariaControls()}-opt-1`)
    expectActiveRow(ariaControls()!, ariaActiveDescendant())

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(ariaControls()).toBeUndefined()
    expect(ariaActiveDescendant()).toBeUndefined()
  })
})

// ============================================================================
// POO-620 审查 P3-2 — the report merge must be last-writer-SAFE: when one
// float closes in the same commit another opens, the closing float's null
// lands AFTER the opening float's report (the label menu sits later in JSX
// than the mention menu) and used to wipe the live wiring — the editor lost
// aria-controls while a menu was still open.
// ============================================================================
describe('PSH-01 — the report merge is last-writer-safe (POO-620 审查 P3-2)', () => {
  it('switching # → @ keeps the mention list wired (the closing # menu must not wipe it)', () => {
    harness()
    typeComposerText('#')
    expect(screen.getByTestId('inline-label-menu')).toBeTruthy()
    expect(ariaControls()).toMatch(/^composer-label-list/)

    // Replace the draft in one commit: the # menu closes while the @ menu
    // opens. The mention menu renders BEFORE the label menu, so the label's
    // close-report (null) fires last — it must not erase the mention's
    // just-published report.
    typeComposerText('@p')
    expect(screen.getByTestId('inline-mention-menu')).toBeTruthy()
    expect(screen.queryByTestId('inline-label-menu')).toBeNull()
    expect(ariaControls()).toMatch(/^composer-mention-list/)
    expect(ariaActiveDescendant()).toBe(`${ariaControls()}-opt-0`)
  })
})

// ============================================================================
// POO-620 审查 P3-1 — the floats' list ids are per-instance: two same-screen
// composers (each with its @ menu open) must not render duplicate listbox
// ids, or the editor's aria pointer could land in the OTHER composer's panel.
// String-level uniqueness of the rendered ids is the contract under test.
// ============================================================================
describe('PSH-01 — the list ids are instance-unique (POO-620 审查 P3-1)', () => {
  it('two same-screen composers render distinct mention list ids', () => {
    harness()
    const firstEditor = latestInputProps.current
    // The second mount's harness store-write lands on the ALREADY mounted
    // first composer — under act, like any subscriber state update.
    act(() => { harness() })
    const secondEditor = latestInputProps.current
    expect(firstEditor).toBeTruthy()
    expect(secondEditor).toBeTruthy()

    // Open the @ menu in BOTH composers (each drives its own instance state).
    act(() => {
      for (const editorProps of [firstEditor, secondEditor]) {
        ;(editorProps!.onChange as (value: string) => void)?.('@p')
        ;(editorProps!.onInput as (value: string, caret: number) => void)?.('@p', 2)
      }
    })

    const lists = document.querySelectorAll('[role="listbox"][id^="composer-mention-list"]')
    expect(lists).toHaveLength(2)
    expect(lists[0]!.id).not.toBe(lists[1]!.id)
    // Both stay real listboxes.
    expect(lists[0]!.getAttribute('role')).toBe('listbox')
    expect(lists[1]!.getAttribute('role')).toBe('listbox')
  })
})
