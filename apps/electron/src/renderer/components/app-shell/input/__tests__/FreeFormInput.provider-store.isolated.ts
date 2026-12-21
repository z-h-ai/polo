/** POO-391 真机验收缺陷① · FreeFormInput reads and writes the AMBIENT jotai
 * store. The production root <JotaiProvider> (main.tsx) passes NO `store`, so
 * it creates its own store — the composer's mount hydration
 * (`ensureInputSettingsLoaded(store)`) and the `input:changed` push MUST act
 * on THAT store, or the composer and the probe stay on their initial defaults
 * forever while saves still persist (the real-device defect).
 *
 * This file reproduces exactly that arrangement: FreeFormInput and a probe
 * component (`useAtomValue(inputSettingsAtom)`) are rendered side by side
 * under a jotai <Provider> WITHOUT a `store` prop. Every assertion pairs
 * "the composer/probe moved" with "getDefaultStore() did NOT move".
 *
 * Mount recipe: the same proven heavy-leaf stubs as
 * FreeFormInput.settings-reactive.isolated.ts (whose renders run WITHOUT a
 * Provider, so their hooks fall back to the default store and cannot catch
 * this defect class). Kept in a separate file so those four green cases keep
 * their store semantics untouched.
 * Run per-file: `bun test ./apps/electron/src/renderer/components/app-shell/input/__tests__/FreeFormInput.provider-store.isolated.ts` */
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
const { act, cleanup, render, waitFor } = await import('@testing-library/react')
const { FreeFormInput } = await import('../FreeFormInput')
const { I18nextProvider } = await import('react-i18next')
const { getDefaultStore, Provider, useAtomValue } = await import('jotai')
const { inputSettingsAtom } = await import('@/atoms/app-settings')

// The jotai default store is a file-wide singleton; pin it before each test so
// the "the default store never moved" assertions start from a known state.
const defaultStore = getDefaultStore()

/** Probe inside the SAME <Provider>: reads the store the composer reads. */
function InputSettingsProbe() {
  const settings = useAtomValue(inputSettingsAtom)
  return createElement('div', {
    'data-testid': 'probe-input-settings',
    'data-auto-capitalisation': String(settings.autoCapitalisation),
    'data-send-key': settings.sendMessageKey,
    'data-spell-check': String(settings.spellCheck),
  })
}

interface Persisted {
  autoCapitalisation: boolean
  sendMessageKey: 'enter' | 'cmd-enter'
  spellCheck: boolean
}

// Review-B M3 push channel: each per-store wiring registers one listener here.
const pushListeners: Array<(settings: Persisted) => void> = []

function makeHarness(persisted: Persisted): void {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getAutoCapitalisation: async () => persisted.autoCapitalisation,
      setAutoCapitalisation: async () => {},
      getSendMessageKey: async () => persisted.sendMessageKey,
      setSendMessageKey: async () => {},
      getSpellCheck: async () => persisted.spellCheck,
      setSpellCheck: async () => {},
      onInputSettingsChange: (cb: (settings: Persisted) => void) => {
        pushListeners.push(cb)
        return () => {}
      },
    },
  })
}

/** FreeFormInput + probe under one <Provider> with NO `store` prop — the
 * exact production main.tsx arrangement that shipped the defect. */
function renderComposer(persisted: Persisted) {
  makeHarness(persisted)
  return render(createElement(
    Provider,
    null,
    createElement(TooltipProvider as unknown as (props: { children?: ReactElement }) => ReactElement, {}, createElement(I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactElement }) => ReactElement, { i18n },
      createElement(InputSettingsProbe),
      createElement(FreeFormInput, {
        currentModel: '',
        inputValue: 'hello draft',
        onInputChange: () => {},
        onSubmit: () => {},
      } as never),
    )),
  ))
}

const probe = () => document.querySelector('[data-testid="probe-input-settings"]') as HTMLElement
const stub = () => document.querySelector('[data-testid="rich-input-stub"]') as HTMLElement

const DEFAULTS: Persisted = { autoCapitalisation: false, sendMessageKey: 'enter', spellCheck: false }

beforeEach(async () => {
  await i18n.changeLanguage('en')
  cleanup()
  pushListeners.length = 0
  defaultStore.set(inputSettingsAtom, { ...DEFAULTS })
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).electronAPI
})

describe('FreeFormInput under <Provider> (POO-391 真机验收缺陷①)', () => {
  it('mount hydration lands in the Provider-created store; getDefaultStore() never moves', async () => {
    // Persisted values that DIFFER from the atom defaults: if the loader wrote
    // the default store (the defect), neither the probe nor the composer's
    // spell-check prop would ever move.
    renderComposer({ autoCapitalisation: true, sendMessageKey: 'cmd-enter', spellCheck: true })

    // Before the load lands, the probe still shows the atom defaults.
    expect(probe().getAttribute('data-send-key')).toBe('enter')

    // The mount effect's ensureInputSettingsLoaded(store) hydrated the AMBIENT
    // store — the probe (same store) follows.
    await waitFor(() => expect(probe().getAttribute('data-send-key')).toBe('cmd-enter'))
    await waitFor(() => expect(probe().getAttribute('data-spell-check')).toBe('true'))
    await waitFor(() => expect(probe().getAttribute('data-auto-capitalisation')).toBe('true'))

    // The composer's OWN read path followed too — spellCheck reached the real
    // RichTextInput seam as a prop.
    await waitFor(() => expect(stub().getAttribute('data-spellcheck')).toBe('true'))

    // The push channel is wired once for THIS store (per-store WeakSet).
    expect(pushListeners.length).toBe(1)

    // The default store is exactly what beforeEach seeded — nothing else.
    expect(defaultStore.get(inputSettingsAtom)).toEqual({ ...DEFAULTS })
  })

  it('an input:changed push re-applies to the Provider store; getDefaultStore() still never moves', async () => {
    renderComposer({ ...DEFAULTS })
    await waitFor(() => expect(probe().getAttribute('data-spell-check')).toBe('false'))

    // Main/settings side pushes new settings — what a「发送方式」write fires
    // for writes from any window / main-process-initiated changes.
    await act(async () => {
      pushListeners[0]!({ autoCapitalisation: true, sendMessageKey: 'cmd-enter', spellCheck: true })
    })

    await waitFor(() => expect(probe().getAttribute('data-send-key')).toBe('cmd-enter'))
    expect(probe().getAttribute('data-spell-check')).toBe('true')
    expect(probe().getAttribute('data-auto-capitalisation')).toBe('true')
    // The composer follows the push too — no remount needed.
    await waitFor(() => expect(stub().getAttribute('data-spellcheck')).toBe('true'))

    // …and it landed in the ambient store only.
    expect(defaultStore.get(inputSettingsAtom)).toEqual({ ...DEFAULTS })
  })
})
