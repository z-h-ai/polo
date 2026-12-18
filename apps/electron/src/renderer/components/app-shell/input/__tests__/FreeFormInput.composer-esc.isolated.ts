/** POO-414 review round 2 — the composer's Escape wiring during the pinyin
 * load window, in its OWN cold process.
 *
 * Why a separate file: the armed window this case pins (a zero-row `$fb`
 * query closed the panel and is waiting on the matcher) only exists while
 * the shared pinyin module has NOT landed. Any sibling suite (e.g.
 * FreeFormInput.composer-plus) lands the module with its first `$fb` test,
 * so inside that process the window is unobservable and the case cannot
 * discriminate. The lane runner executes every `.isolated.ts` in its own
 * process, so HERE the module is guaranteed unlanded when the test starts.
 *
 * Case: type `$fb` (zero rows, panel closed, landing rerun ARMED), press Esc
 * — the panel is closed, so the composer's Escape branch must treat it as an
 * explicit dismiss (`close()` disarms the rerun) — then give the real chunk
 * its landing window: a build that ignores Esc pops the `$fb` panel over the
 * still-armed query (pre-fix behavior), while the fixed build keeps it
 * closed and a fresh `$fb` afterwards still opens the panel normally.
 * Run per-file: `bun test --isolate ./apps/electron/src/renderer/components/app-shell/input/__tests__/FreeFormInput.composer-esc.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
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

// --- The composer's editable stub — same contract as the composer-plus one:
// renders the REAL value prop, fires the real onInput/onKeyDown props, and
// mirrors the REAL RichTextInputHandle's composition split (committed
// value/caret refs vs the getRenderedInput DOM truth). ---
const stubState = { value: '', caret: 0, focusCount: 0, renderedValue: null as string | null, renderedCaret: null as number | null }
const latestInputProps: { current: Record<string, ((...args: unknown[]) => unknown) | undefined> | null } = { current: null }

const { forwardRef, useImperativeHandle } = await import('react')
const RichTextInputStub = forwardRef((props: Record<string, unknown>, ref) => {
  latestInputProps.current = {
    ...(props as Record<string, ((...args: unknown[]) => unknown) | undefined>),
    onCompositionInput: (value: unknown, caret: unknown) => {
      stubState.renderedValue = value as string
      stubState.renderedCaret = caret as number
      ;(props.onCompositionInput as ((...args: unknown[]) => unknown) | undefined)?.(value, caret)
    },
  } as never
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

const { TooltipProvider } = await import('@polo-ai/ui')
const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { FreeFormInput } = await import('../FreeFormInput')

const SKILLS: ProjectCallableSkill[] = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: '🚀', source: 'project', skillId: 'id-1', spaceName: null },
]

function harness() {
  const props = {
    currentModel: '',
    projectComposer: true,
    inputValue: stubState.value,
    onSubmit: () => {},
    onInputChange: () => {},
    composerSkills: SKILLS,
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

/** Types into the composer through the real onInput path (value + caret).
 * Normal input updates what the editor renders AND the committed frame —
 * clear the composing-frame record so getRenderedInput tracks the value. */
function typeComposerText(text: string, caret?: number) {
  stubState.value = text
  stubState.caret = caret ?? text.length
  stubState.renderedValue = null
  stubState.renderedCaret = null
  const props = latestInputProps.current
  act(() => {
    ;(props?.onInput as ((value: string, caret: number) => void) | undefined)?.(text, stubState.caret)
    ;(props?.onChange as ((value: string) => void) | undefined)?.(text)
  })
}

beforeEach(() => {
  document.body.innerHTML = ''
  stubState.value = ''
  stubState.caret = 0
  stubState.focusCount = 0
  stubState.renderedValue = null
  stubState.renderedCaret = null
  latestInputProps.current = null
})

afterEach(() => {
  cleanup()
})

describe('POO-414 review round 2 — Esc during the pinyin load window (cold process)', () => {
  it('a zero-row `$fb` armed by typing stays dismissed after Esc + landing; a fresh `$fb` still opens', async () => {
    harness()
    // Cold process: `$fb` has no substring hit → panel closed, rerun armed.
    typeComposerText('$fb')
    expect(screen.queryByTestId('inline-skill-mention')).toBeNull()
    // The panel is CLOSED, so Esc reaches the composer's Escape branch and
    // must count as an explicit dismiss (close() disarms the rerun).
    fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Escape' })
    // The real chunk's landing window: a build that ignores Esc pops the
    // `$fb` panel here over the still-armed query (pre-fix behavior). The
    // real import lands in well under a second (observed ~20–90 ms cold),
    // so a 1 s settle leaves the pop no room to hide.
    await new Promise(resolve => setTimeout(resolve, 1000))
    expect(screen.queryByTestId('inline-skill-mention')).toBeNull()
    // Sanity: the module HAS landed — a fresh `$fb` opens the panel.
    typeComposerText('$fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    expect(screen.getByTestId('inline-skill-mention').textContent).toContain('发布检查清单')
  })
})
