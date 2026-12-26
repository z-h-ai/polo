/**
 * POO-391 真机验收缺陷① · ConversationSettingsPage writes the AMBIENT jotai
 * store (isolated happy-dom render).
 *
 * The production root <JotaiProvider> (main.tsx) passes NO `store`, so it
 * creates its own store and every useAtomValue reader inside it resolves
 * THAT store — a getDefaultStore() write lands somewhere the UI never reads
 * (the real-device defect: settings saved fine, controls never flipped).
 *
 * So this file reproduces exactly that environment: the page is rendered
 * under a jotai <Provider> WITHOUT a `store` prop, next to a probe component
 * that reads `useAtomValue(inputSettingsAtom)` from the same provider store.
 * Every assertion pairs "the UI/probe moved" with "getDefaultStore() did NOT
 * move" — proving the load and the optimistic save ride the ambient store.
 * Run per-file: `bun test ./apps/electron/src/renderer/pages/settings/__tests__/ConversationSettingsPage.provider-store.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore, Provider, useAtomValue } from 'jotai'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
  clientWorkbenchPrimaryClassName: '',
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))

const toasts: string[] = []
mock.module('sonner', () => ({
  toast: {
    success: (message: string) => { toasts.push(`success:${message}`) },
    error: (message: string) => { toasts.push(`error:${message}`) },
    info: (message: string) => { toasts.push(`info:${message}`) },
  },
}))
mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
  loadChunkWithFreshUrl: (load: () => Promise<unknown>) => load,
  pickChunkExport: (ns: object, name: string) => (ns as Record<string, unknown>)[name],
}))

mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title?: string }) => createElement('header', null, title),
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}))
mock.module('@/components/ui/EditPopover', () => ({
  EditPopover: () => null,
  EditButton: () => null,
  getEditConfig: () => ({}),
}))
mock.module('@/components/info/Info_DataTable', () => ({
  Info_DataTable: () => null,
  SortableHeader: () => null,
}))
mock.module('@/components/info/Info_Badge', () => ({
  Info_Badge: () => null,
}))

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { default: ConversationSettingsPage } = await import('../ConversationSettingsPage')
const { inputSettingsAtom } = await import('@/atoms/app-settings')
const { committedSpaceKindAtom } = await import('@/atoms/tab-browser')

/** Probe inside the SAME <Provider>: reads the ambient store like the UI does. */
function InputSettingsProbe() {
  const settings = useAtomValue(inputSettingsAtom)
  return createElement('div', {
    'data-testid': 'probe-input-settings',
    'data-auto-capitalisation': String(settings.autoCapitalisation),
    'data-send-key': settings.sendMessageKey,
    'data-spell-check': String(settings.spellCheck),
  })
}

interface HarnessState {
  autoCapitalisation: boolean
  spellCheck: boolean
  sendMessageKey: 'enter' | 'cmd-enter'
  browserTool: boolean
  inline: boolean
  canvas: boolean
  richToolDescriptions: boolean
  gates: { inline: boolean; canvas: boolean }
  failNextWrite: boolean
}

interface HarnessCalls {
  setAutoCapitalisation: Array<boolean>
  setSpellCheck: Array<boolean>
  setSendMessageKey: Array<'enter' | 'cmd-enter'>
  getCapabilityGates: number
}

function makeApi(options: { input?: Partial<Pick<HarnessState, 'autoCapitalisation' | 'spellCheck' | 'sendMessageKey'>> } = {}): { state: HarnessState; calls: HarnessCalls } {
  const state: HarnessState = {
    autoCapitalisation: false,
    spellCheck: false,
    sendMessageKey: 'enter',
    browserTool: true,
    inline: true,
    canvas: true,
    richToolDescriptions: true,
    gates: { inline: false, canvas: false },
    failNextWrite: false,
    ...options.input,
  }
  const calls: HarnessCalls = {
    setAutoCapitalisation: [],
    setSpellCheck: [],
    setSendMessageKey: [],
    getCapabilityGates: 0,
  }
  const write = (apply: () => void) => {
    // A failed write persists nothing — the page must flip the control back.
    if (state.failNextWrite) {
      state.failNextWrite = false
      throw new Error('config store down')
    }
    apply()
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getAutoCapitalisation: async () => state.autoCapitalisation,
      setAutoCapitalisation: async (enabled: boolean) => { write(() => { state.autoCapitalisation = enabled }); calls.setAutoCapitalisation.push(enabled) },
      getSpellCheck: async () => state.spellCheck,
      setSpellCheck: async (enabled: boolean) => { write(() => { state.spellCheck = enabled }); calls.setSpellCheck.push(enabled) },
      getSendMessageKey: async () => state.sendMessageKey,
      setSendMessageKey: async (key: 'enter' | 'cmd-enter') => { write(() => { state.sendMessageKey = key }); calls.setSendMessageKey.push(key) },
      getBrowserToolEnabled: async () => state.browserTool,
      setBrowserToolEnabled: async () => {},
      getGenerativeUiInlineEnabled: async () => state.inline,
      setGenerativeUiInlineEnabled: async () => {},
      getGenerativeUiCanvasEnabled: async () => state.canvas,
      setGenerativeUiCanvasEnabled: async () => {},
      getRichToolDescriptions: async () => state.richToolDescriptions,
      setRichToolDescriptions: async () => {},
      getCapabilityGates: async () => {
        calls.getCapabilityGates += 1
        return state.gates
      },
      getToolIconMappings: async () => [],
      getToolIconConfigPath: async () => '/tmp/polo-config/tool-icons/tool-icons.json',
    },
  })
  return { state, calls }
}

// The jotai default store is a file-wide singleton; pin it before each test
// so the "the default store never moved" assertions start from a known state.
const defaultStore = getDefaultStore()

/** Renders the page AND the probe under one <Provider> with no `store` prop —
 * the exact production main.tsx arrangement that shipped the defect. */
function renderPageWithProbe() {
  const Page = ConversationSettingsPage as unknown as () => ReactElement
  return render(createElement(
    I18nextProvider,
    { i18n },
    createElement(
      Provider,
      null,
      createElement(Page),
      createElement(InputSettingsProbe),
    ),
  ))
}

const probe = () => document.querySelector('[data-testid="probe-input-settings"]') as HTMLElement

function switchOf(testid: string): HTMLElement {
  return screen.getByTestId(testid).querySelector('[role="switch"]') as HTMLElement
}

const DEFAULTS = { autoCapitalisation: false, sendMessageKey: 'enter' as const, spellCheck: false }

beforeEach(async () => {
  await i18n.changeLanguage('en')
  toasts.length = 0
  defaultStore.set(inputSettingsAtom, { ...DEFAULTS })
  defaultStore.set(committedSpaceKindAtom, null)
})

afterEach(cleanup)

describe('ConversationSettingsPage under <Provider> (POO-391 真机验收缺陷①)', () => {
  it('mount-load hydrates the Provider-created store; getDefaultStore() stays untouched', async () => {
    // Persisted state that DIFFERS from the atom defaults: if the loader wrote
    // the default store (the defect), the probe would never see it.
    makeApi({ input: { sendMessageKey: 'cmd-enter', spellCheck: true } })
    renderPageWithProbe()

    // Before the load lands, the probe still shows the atom defaults.
    expect(probe().getAttribute('data-send-key')).toBe('enter')
    await waitFor(() => expect(probe().getAttribute('data-send-key')).toBe('cmd-enter'))
    await waitFor(() => expect(probe().getAttribute('data-spell-check')).toBe('true'))

    // …and it landed in the AMBIENT store only: the default store is exactly
    // what this file seeded it with.
    expect(defaultStore.get(inputSettingsAtom)).toEqual(DEFAULTS)
  })

  it('the three input controls flip the UI and the probe together, and never write getDefaultStore()', async () => {
    const { calls } = makeApi()
    renderPageWithProbe()
    await waitFor(() => expect(probe().getAttribute('data-spell-check')).toBe('false'))

    // Spell check on: the switch flips, the probe follows.
    fireEvent.click(switchOf('conversation-toggle-spellcheck'))
    await waitFor(() => expect(calls.setSpellCheck).toEqual([true]))
    await waitFor(() => expect(switchOf('conversation-toggle-spellcheck').getAttribute('aria-checked')).toBe('true'))
    await waitFor(() => expect(probe().getAttribute('data-spell-check')).toBe('true'))

    // Auto-capitalisation on: same pairing.
    fireEvent.click(switchOf('conversation-toggle-autocapitalize'))
    await waitFor(() => expect(calls.setAutoCapitalisation).toEqual([true]))
    await waitFor(() => expect(switchOf('conversation-toggle-autocapitalize').getAttribute('aria-checked')).toBe('true'))
    await waitFor(() => expect(probe().getAttribute('data-auto-capitalisation')).toBe('true'))

    // Send key → ⌘/Ctrl+Enter: the second segment becomes checked.
    const segments = screen.getByTestId('conversation-send-key').querySelectorAll('[role="radio"]')
    fireEvent.click(segments[1]!)
    await waitFor(() => expect(calls.setSendMessageKey).toEqual(['cmd-enter']))
    await waitFor(() => expect((segments[1] as HTMLElement).getAttribute('aria-checked')).toBe('true'))
    await waitFor(() => expect(probe().getAttribute('data-send-key')).toBe('cmd-enter'))

    // All three writes reached the ambient store — getDefaultStore() never
    // moved (the defect had it carrying the truth the UI could not see).
    expect(defaultStore.get(inputSettingsAtom)).toEqual(DEFAULTS)
    expect(toasts).toEqual([])
  })

  it('a failed save rolls back ONLY the touched keys; getDefaultStore() still never moves', async () => {
    // Discriminating version (review fix-F D-1): the previous shape asserted a
    // rollback from the atom defaults, which stayed green on the BASELINE too
    // — there the optimistic write never reached the ambient store at all, so
    // "back to false" was trivially true. So first land a REAL optimistic
    // write (spellCheck → true, visible in the probe), then fail a different
    // key: the rollback must revert autoCapitalisation alone and leave
    // spellCheck (both switch and probe) at true.
    const { state, calls } = makeApi()
    renderPageWithProbe()

    // Settle the mount load BEFORE any click: the load writes the PERSISTED
    // values into the ambient store, and a click racing ahead of it would be
    // clobbered by that late write. getCapabilityGates is awaited AFTER the
    // input-triple write in the same load chain, so reaching it proves the
    // hydration has landed.
    await waitFor(() => expect(calls.getCapabilityGates).toBe(1))

    // 1. A successful write first: spellCheck → true, optimistic, in the probe.
    fireEvent.click(switchOf('conversation-toggle-spellcheck'))
    await waitFor(() => expect(switchOf('conversation-toggle-spellcheck').getAttribute('aria-checked')).toBe('true'))
    await waitFor(() => expect(probe().getAttribute('data-spell-check')).toBe('true'))

    // 2. Fail the NEXT write: autoCapitalisation.
    state.failNextWrite = true
    fireEvent.click(switchOf('conversation-toggle-autocapitalize'))

    // 3. The failed key rolls back; the earlier one survives.
    await waitFor(() => expect(toasts).toEqual(['error:Failed']))
    expect(switchOf('conversation-toggle-autocapitalize').getAttribute('aria-checked')).toBe('false')
    expect(probe().getAttribute('data-auto-capitalisation')).toBe('false')
    expect(switchOf('conversation-toggle-spellcheck').getAttribute('aria-checked')).toBe('true')
    expect(probe().getAttribute('data-spell-check')).toBe('true')
    expect(defaultStore.get(inputSettingsAtom)).toEqual(DEFAULTS)
  })
})
