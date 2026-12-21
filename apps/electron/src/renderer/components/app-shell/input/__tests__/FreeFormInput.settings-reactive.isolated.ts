/** POO-391 U3: the composer's input settings are REACTIVE. The REAL
 * FreeFormInput is mounted once and the shared `inputSettingsAtom` is updated
 * under it — the send key (Enter vs ⌘/Ctrl+Enter), spell check and auto-
 * capitalisation must all follow WITHOUT a remount or conversation switch
 * (USET-05/06). Mounted through the same stub recipe as the submit-gate
 * harness; the RichTextInput stub forwards keydown/input so the REAL send
 * gate and auto-capitalsation paths run. */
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

// Same heavy-leaf stubs as FreeFormInput.submit-gate.isolated.ts.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: (props: {
    value?: string
    onChange?: (value: string) => void
    onInput?: (value: string, cursorPosition: number) => void
    onKeyDown?: (e: unknown) => void
    spellCheck?: boolean
    className?: string
    placeholder?: string | string[]
  }) =>
    createElement('div', {
      'data-testid': 'rich-input-stub',
      className: props.className,
      'data-spellcheck': String(props.spellCheck ?? false),
      onKeyDown: props.onKeyDown,
      // Test seam: typing reaches BOTH real composer paths, exactly like the
      // real RichTextInput does — onChange (draft state sync) AND onInput
      // (inline menus + auto-capitalisation). The typed text rides on
      // data-input-value (a div has no value setter).
      onInput: (e: { target: Element }) => {
        const value = (e.target as HTMLElement).getAttribute('data-input-value')
        if (value !== null) {
          props.onChange?.(value)
          props.onInput?.(value, value.length)
        }
      },
    }, props.value ?? ''),
}))
mock.module('@/components/ServerDirectoryBrowser', () => ({
  ServerDirectoryBrowser: () => null,
}))
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: () => null,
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

const { TooltipProvider } = await import('@polo-ai/ui')
const { act, cleanup, fireEvent, render, waitFor } = await import('@testing-library/react')
const { FreeFormInput } = await import('../FreeFormInput')
const { I18nextProvider } = await import('react-i18next')
const { getDefaultStore } = await import('jotai')
const { inputSettingsAtom } = await import('@/atoms/app-settings')

const store = getDefaultStore()

// Review-B M3: the input:changed push channel — `wireInputSettingsPush` is a
// module-level once-per-process registration, so the listener is captured
// here and the push test below must run FIRST in this file.
const pushListeners: Array<(settings: { autoCapitalisation: boolean; sendMessageKey: 'enter' | 'cmd-enter'; spellCheck: boolean }) => void> = []

interface Harness {
  persisted: { autoCapitalisation: boolean; sendMessageKey: 'enter' | 'cmd-enter'; spellCheck: boolean }
  submissions: Array<{ message: string }>
}

function makeHarness(overrides: Partial<Harness['persisted']> = {}): Harness {
  const harness: Harness = {
    persisted: {
      autoCapitalisation: false,
      sendMessageKey: 'enter',
      spellCheck: false,
      ...overrides,
    },
    submissions: [],
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getAutoCapitalisation: async () => harness.persisted.autoCapitalisation,
      setAutoCapitalisation: async () => {},
      getSendMessageKey: async () => harness.persisted.sendMessageKey,
      setSendMessageKey: async () => {},
      getSpellCheck: async () => harness.persisted.spellCheck,
      setSpellCheck: async () => {},
      onInputSettingsChange: (cb: (settings: Harness['persisted']) => void) => {
        pushListeners.push(cb)
        return () => {}
      },
    },
  })
  return harness
}

function renderComposer(harness: Harness) {
  store.set(inputSettingsAtom, { ...harness.persisted })
  return render(createElement(TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement, {}, createElement(I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactElement }) => ReactElement, { i18n }, createElement(
    FreeFormInput,
    {
      currentModel: '',
      inputValue: 'hello draft',
      onInputChange: () => {},
      onSubmit: (message: string) => { harness.submissions.push({ message }) },
    } as never,
  ))))
}

const stub = () => document.querySelector('[data-testid="rich-input-stub"]') as HTMLElement

function keyEnter(init: { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }) {
  fireEvent.keyDown(stub(), { key: 'Enter', shiftKey: init.shiftKey ?? false, metaKey: init.metaKey ?? false, ctrlKey: init.ctrlKey ?? false })
}

function typeText(text: string) {
  stub().setAttribute('data-input-value', text)
  fireEvent(stub(), new Event('input', { bubbles: true }))
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  cleanup()
  pushListeners.length = 0
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

describe('FreeFormInput settings-reactive (POO-391 U3)', () => {
  it('review-B M3: an input:changed push re-applies the new settings to the live composer immediately — no remount', async () => {
    const harness = makeHarness({ sendMessageKey: 'enter' })
    renderComposer(harness)
    await new Promise(resolve => setTimeout(resolve, 20)) // let the mount hydration settle

    // This is the first mount of the process, so the push channel wired HERE.
    expect(pushListeners.length).toBe(1)
    const nodeBefore = stub()
    expect(nodeBefore).toBeTruthy()

    // Main/settings side pushes new settings (what a「发送方式」write fires).
    await act(async () => {
      pushListeners[0]!({ autoCapitalisation: false, sendMessageKey: 'cmd-enter', spellCheck: false })
    })

    // Plain Enter immediately only adds a newline — no submission.
    keyEnter({})
    expect(harness.submissions.length).toBe(0)
    // ⌘/Ctrl+Enter sends right away.
    typeText('pushed draft')
    keyEnter({ metaKey: true })
    await waitFor(() => expect(harness.submissions.length).toBe(1))
    expect(harness.submissions[0]!.message).toBe('pushed draft')

    // The composer was NEVER remounted — same DOM node.
    expect(stub()).toBe(nodeBefore)
  })

  it('the send key follows the atom live: Enter sends before, plain Enter stops sending after switching to cmd-enter — no remount', async () => {
    const harness = makeHarness({ sendMessageKey: 'enter' })
    renderComposer(harness)
    await new Promise(resolve => setTimeout(resolve, 20)) // let the mount hydration settle

    const nodeBefore = stub()
    expect(nodeBefore).toBeTruthy()

    // Enter mode: plain Enter sends.
    keyEnter({})
    await waitFor(() => expect(harness.submissions.length).toBe(1))
    expect(harness.submissions[0]!.message).toBe('hello draft')

    // Switch the preference under the LIVE composer (what the settings page
    // write + input:changed push effectively do) and flush the re-render.
    await act(async () => {
      store.set(inputSettingsAtom, { autoCapitalisation: false, sendMessageKey: 'cmd-enter', spellCheck: false })
    })

    // Plain Enter now only adds a newline — no submission.
    keyEnter({})
    expect(harness.submissions.length).toBe(1)
    // ⌘/Ctrl+Enter sends (the first send cleared the draft — type again).
    typeText('second draft')
    keyEnter({ metaKey: true })
    await waitFor(() => expect(harness.submissions.length).toBe(2))
    expect(harness.submissions[1]!.message).toBe('second draft')

    // The composer was NEVER remounted — same DOM node, same draft.
    expect(stub()).toBe(nodeBefore)
    expect(nodeBefore.textContent).toBe('') // draft cleared by the second send, nothing re-seeded
  })

  it('spell check flips live with the atom', async () => {
    const harness = makeHarness({ spellCheck: false })
    renderComposer(harness)
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(stub().getAttribute('data-spellcheck')).toBe('false')
    await act(async () => {
      store.set(inputSettingsAtom, { autoCapitalisation: false, sendMessageKey: 'enter', spellCheck: true })
    })
    await waitFor(() => expect(stub().getAttribute('data-spellcheck')).toBe('true'))
  })

  it('auto-capitalisation flips live with the atom', async () => {
    const harness = makeHarness({ autoCapitalisation: false })
    renderComposer(harness)
    await new Promise(resolve => setTimeout(resolve, 20))

    // Off: the typed first letter stays lowercase.
    typeText('q')
    await waitFor(() => expect(stub().textContent).toBe('q'))

    // On: the next typed first letter is capitalised (REAL handleInputChange path).
    await act(async () => {
      store.set(inputSettingsAtom, { autoCapitalisation: true, sendMessageKey: 'enter', spellCheck: false })
    })
    typeText('w')
    await waitFor(() => expect(stub().textContent).toBe('W'))
  })
})
