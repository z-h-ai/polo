/** POO-339 — the composer side of the inline-card insert+send contract.
 * The REAL FreeFormInput is mounted and the EXACT sequence the fixed
 * GenUICard produces is replayed through the real window-event pipeline:
 * craft:insert-text synchronously, then craft:submit-input deferred by one
 * macrotask (the card defers because the insert lands in React state on the
 * NEXT render — a submit dispatched in the same tick reads the pre-insert
 * (empty) value and is dropped as "no content", which is precisely the
 * v0.59.0 bug; the contrasting case below pins that drop). A passing
 * sequence submits exactly once with the inserted text and clears the
 * composer; the synchronous pair never submits and the text stays.
 *
 * POO-567 review P1-4 adds the plan-card revise prefill contract on the same
 * channel: mode 'if-empty' never overwrites a non-empty draft (the user is
 * already writing their feedback) and prefills an empty one.
 *
 * Same harness as FreeFormInput.submit-gate.isolated.ts (copied stubs; that
 * file is untouched). Run per-file:
 * `bun test --isolate ./apps/electron/src/renderer/components/app-shell/input/__tests__/FreeFormInput.gen-ui-send.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'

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

// Heavy leaves the composer pulls but this contract does not exercise —
// stubbed at the module boundary exactly like the submit-gate harness does.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: (props: { value?: string; onInput?: (e: unknown) => void; className?: string; 'data-testid'?: string; placeholder?: string | string[] }) =>
    createElement('div', {
      'data-testid': props['data-testid'] ?? 'rich-input-stub',
      className: props.className,
      'data-placeholder': Array.isArray(props.placeholder)
        ? `rotating:${props.placeholder.length}`
        : (props.placeholder ?? ''),
    }, props.value ?? ''),
}))
mock.module('@/components/ServerDirectoryBrowser', () => ({
  ServerDirectoryBrowser: () => null,
}))
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: (props: { attachments?: unknown[] }) =>
    createElement('div', { 'data-testid': 'attachment-preview-stub', 'data-count': String(props.attachments?.length ?? 0) }),
}))
mock.module('@/components/chat/ElementReferenceChips', () => ({
  ElementReferenceChips: () => null,
}))
mock.module('@/components/project-context/ProjectAssetChip', () => ({
  ProjectAssetDraftChips: () => null,
}))
mock.module('@/components/project-context/AssetMentionPopover', () => ({
  AssetMentionPopover: () => null,
  useAssetMention: () => ({
    isOpen: false,
    handleInputChanged: () => false,
    handleKeyDown: () => false,
    choose: () => {},
    close: () => {},
  }),
}))
mock.module('@/components/ui/EditPopover', () => ({
  EditPopover: () => null,
  getEditConfig: () => null,
}))
mock.module('@/components/ui/label-icon', () => ({
  LabelIcon: () => createElement('span', { 'data-testid': 'label-icon-stub' }),
}))
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ showEscapeOverlay: false }),
  EscapeInterruptProvider: (props: { children?: React.ReactNode }) => props.children ?? null,
}))
mock.module('@/components/app-shell/input/ToolbarStatusSlot', () => ({
  ToolbarStatusSlot: () => null,
}))
// Tooltip surfaces need the provider — the production shell mounts one; the
// isolated harness mirrors that.
const { TooltipProvider } = await import('@polo-ai/ui')

const { cleanup, render, act } = await import('@testing-library/react')
const { FreeFormInput } = await import('../FreeFormInput')
const { I18nextProvider } = await import('react-i18next')

const SESSION = 'sess-gen-ui-send'

// Session-scoped mount: the card targets craft:* events with this sessionId,
// and the pending-plan resume effect reads the bridge on mount.
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    getPendingPlanExecution: async () => null,
    getAutoCapitalisation: async () => false,
    getSpellCheck: async () => false,
    getSendMessageKey: async () => 'enter',
  },
})

interface Harness {
  inputChanges: string[]
  submissions: string[]
  unmount: () => void
}

function harness(): Harness {
  const handlers = {
    inputChanges: [] as string[],
    submissions: [] as string[],
  }
  const props = {
    currentModel: '',
    inputValue: '',
    onInputChange: (value: string) => { handlers.inputChanges.push(value) },
    onSubmit: (message: string) => { handlers.submissions.push(message) },
    sessionId: SESSION,
  }
  const view = render(createElement(TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement, {}, createElement(I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactElement }) => ReactElement, { i18n }, createElement(
    FreeFormInput,
    props as never,
  ))))
  return { ...handlers, unmount: view.unmount }
}

/** The real insert the card dispatches (GenUICard.dispatchGenUiInsertText). */
const insertText = (text: string) => {
  window.dispatchEvent(new CustomEvent('craft:insert-text', { detail: { text, sessionId: SESSION } }))
}
/** The real submit the card dispatches (GenUICard.dispatchGenUiSubmitInput). */
const submitInput = () => {
  window.dispatchEvent(new CustomEvent('craft:submit-input', { detail: { sessionId: SESSION } }))
}

/** Drain macrotasks: the fixed card's deferred submit rides setTimeout(…, 0). */
const flushTimers = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

beforeEach(() => {
  cleanup()
})

afterEach(() => {
  cleanup()
})

describe('FreeFormInput ← GenUICard insert+send pipeline (POO-339)', () => {
  it('the FIXED card sequence (sync insert, deferred submit) submits exactly once and empties the composer', async () => {
    const { inputChanges, submissions, unmount } = harness()

    // Tick 1: the insert (React state lands on the next render).
    await act(async () => { insertText('写周报') })
    // Tick 2: the deferred submit rides setTimeout(…, 0) — the idiom
    // ChatDisplay already uses for save-then-send.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
      submitInput()
    })

    expect(submissions).toEqual(['写周报'])
    // The submit clears the draft: exactly one EMPTY sync flows out (the
    // insert's own 300ms-debounced parent sync was cancelled by the clear).
    expect(inputChanges).toEqual([''])
    expect(document.querySelector('[data-testid="rich-input-stub"]')!.textContent).toBe('')
    unmount()
  })

  it('the BUGGY v0.59.0 sequence (both events in the same tick) does NOT submit — the text stays in the composer', async () => {
    const { inputChanges, submissions, unmount } = harness()

    // What the card did before the fix: insert + submit back-to-back in one
    // tick, no re-render in between — the submit closure still sees the
    // pre-insert (empty) input and the send is dropped.
    await act(async () => {
      insertText('写周报')
      submitInput()
    })
    expect(submissions).toEqual([])

    // The text is NOT lost: it sits in the composer (the debounced parent
    // sync lands after 300ms) and waits for the user to press send.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    expect(submissions).toEqual([])
    expect(inputChanges).toEqual(['写周报'])
    expect(document.querySelector('[data-testid="rich-input-stub"]')!.textContent).toBe('写周报')
    unmount()
  })
})

// POO-567 review P1-4: the plan card's 要改 prefill rides mode 'if-empty' on
// the same channel — a non-empty draft (the user is already writing their
// feedback) is NEVER overwritten; an empty draft gets the lead-in.
describe('FreeFormInput ← plan-card revise prefill, if-empty mode (POO-567 review P1-4)', () => {
  const prefill = (text: string) => {
    window.dispatchEvent(new CustomEvent('craft:insert-text', { detail: { text, sessionId: SESSION, mode: 'if-empty' } }))
  }

  it('a NON-EMPTY draft is only focused — the lead-in never lands, the feedback stays', async () => {
    const { inputChanges, unmount } = harness()

    // The user is mid-feedback: seed the draft through the plain channel.
    await act(async () => { insertText('请不要把导出函数改名，') })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    expect(inputChanges).toEqual(['请不要把导出函数改名，'])

    // The 要改 click fires the if-empty prefill — it must NOT replace.
    await act(async () => { prefill('plan.revisePrefill') })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    expect(inputChanges).toEqual(['请不要把导出函数改名，'])
    expect(document.querySelector('[data-testid="rich-input-stub"]')!.textContent).toBe('请不要把导出函数改名，')
    unmount()
  })

  it('an EMPTY draft receives the revise lead-in', async () => {
    const { inputChanges, unmount } = harness()

    await act(async () => { prefill('plan.revisePrefill') })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    expect(inputChanges).toEqual(['plan.revisePrefill'])
    expect(document.querySelector('[data-testid="rich-input-stub"]')!.textContent).toBe('plan.revisePrefill')
    unmount()
  })
})
