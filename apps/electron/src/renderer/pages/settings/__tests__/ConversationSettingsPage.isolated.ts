/**
 * POO-391 U3 · ConversationSettingsPage + ShortcutsPage 「聊天输入」(isolated
 * happy-dom render). Proven contracts (USET-05/06/17 unit layer):
 *
 * - every control writes through the RIGHT channel and mirrors the shared
 *   inputSettingsAtom (capabilities keep local state; input triple mirrors
 *   the atom);
 * - a failed save reverts the control to the persisted state and toasts;
 * - a remote-disabled capability renders disabled, checked=false, with the
 *   「已由管理员关闭」 copy and marker (the ungated sibling stays editable);
 * - the 「高级」 group collapses by default and holds the tool-icon table
 *   ONLY in the space interface (committedSpaceKindAtom !== null);
 * - the shortcuts page 「聊天输入」 rows follow the CURRENT send key.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { getDefaultStore } from 'jotai'

mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchPrimaryClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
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
// Tool-icon table machinery the contract doesn't exercise — the table is a
// plain counter so the「高级」presence/absence assertion stays honest.
// EditPopover records its props instead of rendering: the POO-551 review
// assertions need to see which config path the edit entry received.
const editPopoverProps: Array<Record<string, unknown>> = []
mock.module('@/components/ui/EditPopover', () => ({
  EditPopover: (props: Record<string, unknown>) => { editPopoverProps.push(props); return null },
  EditButton: () => null,
  getEditConfig: () => ({}),
}))
mock.module('@/components/info/Info_DataTable', () => ({
  Info_DataTable: (props: { data?: unknown[] }) => createElement('div', { 'data-testid': 'tool-icons-table', 'data-count': String(props.data?.length ?? 0) }),
  SortableHeader: () => null,
}))
mock.module('@/components/info/Info_Badge', () => ({
  Info_Badge: () => null,
}))

GlobalRegistrator.register()
setupI18n()

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { default: ConversationSettingsPage } = await import('../ConversationSettingsPage')
const { inputSettingsAtom } = await import('@/atoms/app-settings')
const { committedSpaceKindAtom } = await import('@/atoms/tab-browser')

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
  setBrowserTool: Array<boolean>
  setInline: Array<boolean>
  setCanvas: Array<boolean>
  setRichToolDescriptions: Array<boolean>
  getCapabilityGates: number
}

function makeApi(options: { gates?: { inline: boolean; canvas: boolean }; failToolIconConfigPath?: boolean } = {}): { state: HarnessState; calls: HarnessCalls } {
  const state: HarnessState = {
    autoCapitalisation: false,
    spellCheck: false,
    sendMessageKey: 'enter',
    browserTool: true,
    inline: true,
    canvas: true,
    richToolDescriptions: true,
    gates: options.gates ?? { inline: false, canvas: false },
    failNextWrite: false,
  }
  const calls: HarnessCalls = {
    setAutoCapitalisation: [],
    setSpellCheck: [],
    setSendMessageKey: [],
    setBrowserTool: [],
    setInline: [],
    setCanvas: [],
    setRichToolDescriptions: [],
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
      setAutoCapitalisation: async (enabled: boolean) => {
        write(() => { state.autoCapitalisation = enabled })
        calls.setAutoCapitalisation.push(enabled)
      },
      getSpellCheck: async () => state.spellCheck,
      setSpellCheck: async (enabled: boolean) => {
        write(() => { state.spellCheck = enabled })
        calls.setSpellCheck.push(enabled)
      },
      getSendMessageKey: async () => state.sendMessageKey,
      setSendMessageKey: async (key: 'enter' | 'cmd-enter') => {
        write(() => { state.sendMessageKey = key })
        calls.setSendMessageKey.push(key)
      },
      getBrowserToolEnabled: async () => state.browserTool,
      setBrowserToolEnabled: async (enabled: boolean) => {
        write(() => { state.browserTool = enabled })
        calls.setBrowserTool.push(enabled)
      },
      getGenerativeUiInlineEnabled: async () => state.inline,
      setGenerativeUiInlineEnabled: async (enabled: boolean) => {
        write(() => { state.inline = enabled })
        calls.setInline.push(enabled)
      },
      getGenerativeUiCanvasEnabled: async () => state.canvas,
      setGenerativeUiCanvasEnabled: async (enabled: boolean) => {
        write(() => { state.canvas = enabled })
        calls.setCanvas.push(enabled)
      },
      getRichToolDescriptions: async () => state.richToolDescriptions,
      setRichToolDescriptions: async (enabled: boolean) => {
        write(() => { state.richToolDescriptions = enabled })
        calls.setRichToolDescriptions.push(enabled)
      },
      getCapabilityGates: async () => {
        calls.getCapabilityGates += 1
        return state.gates
      },
      getToolIconMappings: async () => [{ iconDataUrl: 'data:image/png;base64,x', displayName: 'read', commands: ['read'] }],
      getToolIconConfigPath: async () => {
        if (options.failToolIconConfigPath) throw new Error('CHANNEL_NOT_FOUND')
        return '/tmp/polo-config/tool-icons/tool-icons.json'
      },
    },
  })
  return { state, calls }
}

function renderPage() {
  const Page = ConversationSettingsPage as unknown as () => ReactElement
  return render(createElement(I18nextProvider, { i18n }, createElement(Page)))
}

function switchOf(testid: string): HTMLElement {
  return screen.getByTestId(testid).querySelector('[role="switch"]') as HTMLElement
}

async function openAdvanced() {
  fireEvent.click(screen.getByTestId('conversation-advanced-toggle'))
  await screen.findByText('Rich tool descriptions')
}

// The jotai default store is a file-wide singleton; pin the atoms before each
// test so assertions start from a known state.
const store = getDefaultStore()

beforeEach(async () => {
  await i18n.changeLanguage('en')
  toasts.length = 0
  editPopoverProps.length = 0
  store.set(inputSettingsAtom, { autoCapitalisation: false, sendMessageKey: 'enter', spellCheck: false })
  store.set(committedSpaceKindAtom, null)
})

afterEach(cleanup)

describe('ConversationSettingsPage (POO-391 U3)', () => {
  it('writes each control through its own channel and mirrors the input triple into the atom', async () => {
    const { calls } = makeApi()
    renderPage()

    // The persisted state lands (capabilities + gates read once on mount).
    await waitFor(() => expect(calls.getCapabilityGates).toBe(1))

    // Input triple: atom is the single source; writes go through input:set*.
    fireEvent.click(switchOf('conversation-toggle-spellcheck'))
    await waitFor(() => expect(calls.setSpellCheck).toEqual([true]))
    fireEvent.click(switchOf('conversation-toggle-autocapitalize'))
    await waitFor(() => expect(calls.setAutoCapitalisation).toEqual([true]))
    await waitFor(() => expect(store.get(inputSettingsAtom)).toEqual({ autoCapitalisation: true, sendMessageKey: 'enter', spellCheck: true }))

    // Send key: the segmented control's second segment is ⌘/Ctrl+Enter.
    const segments = screen.getByTestId('conversation-send-key').querySelectorAll('[role="radio"]')
    fireEvent.click(segments[1]!)
    await waitFor(() => expect(calls.setSendMessageKey).toEqual(['cmd-enter']))
    await waitFor(() => expect(store.get(inputSettingsAtom).sendMessageKey).toBe('cmd-enter'))

    // Capabilities keep their own channels (no atom mirror by design).
    fireEvent.click(switchOf('conversation-toggle-generative-ui-inline'))
    fireEvent.click(switchOf('conversation-toggle-generative-ui-canvas'))
    fireEvent.click(switchOf('conversation-toggle-browser'))
    await waitFor(() => expect(calls.setInline).toEqual([false]))
    expect(calls.setCanvas).toEqual([false])
    expect(calls.setBrowserTool).toEqual([false])
  })

  it('a failed save reverts the control and the atom, and toasts the generic failure', async () => {
    const { state } = makeApi()
    renderPage()
    await waitFor(() => expect(switchOf('conversation-toggle-spellcheck').getAttribute('aria-checked')).toBe('false'))

    state.failNextWrite = true
    fireEvent.click(switchOf('conversation-toggle-spellcheck'))

    await waitFor(() => expect(toasts).toEqual(['error:Failed']))
    expect(switchOf('conversation-toggle-spellcheck').getAttribute('aria-checked')).toBe('false') // back to persisted
    expect(store.get(inputSettingsAtom).spellCheck).toBe(false) // atom rolled back too
  })

  it('a remotely disabled capability renders off + disabled with the admin copy; the ungated sibling stays editable', async () => {
    makeApi({ gates: { inline: true, canvas: false } })
    renderPage()

    await screen.findByTestId('conversation-remote-disabled-inline')
    const inlineSwitch = switchOf('conversation-toggle-generative-ui-inline')
    expect((inlineSwitch as HTMLButtonElement).disabled).toBe(true)
    expect(inlineSwitch.getAttribute('aria-checked')).toBe('false') // never shown as on
    expect(screen.getByTestId('conversation-remote-disabled-inline').textContent).toContain('Disabled by your admin')

    // The canvas gate is off — no marker, switch stays enabled and checked.
    expect(screen.queryByTestId('conversation-remote-disabled-canvas')).toBeNull()
    const canvasSwitch = switchOf('conversation-toggle-generative-ui-canvas')
    expect((canvasSwitch as HTMLButtonElement).disabled).toBe(false)
    expect(canvasSwitch.getAttribute('aria-checked')).toBe('true')
  })

  it('「高级」 collapses by default and holds the tool-icon table only inside a space', async () => {
    makeApi()
    renderPage()
    await screen.findByTestId('conversation-advanced-toggle')

    // Collapsed by default — no rich-tool-descriptions row, no table.
    expect(screen.queryByText('Rich tool descriptions')).toBeNull()

    // Pre-space legacy interface: expanding shows rich descriptions but NO
    // tool-icon table (the appearance page keeps that copy there).
    fireEvent.click(screen.getByTestId('conversation-advanced-toggle'))
    await screen.findByText('Rich tool descriptions')
    expect(screen.queryByTestId('tool-icons-table')).toBeNull()

    // Inside a space: collapsing and expanding again mounts the table.
    act(() => { store.set(committedSpaceKindAtom, 'enterprise') })
    fireEvent.click(screen.getByTestId('conversation-advanced-toggle')) // collapse
    fireEvent.click(screen.getByTestId('conversation-advanced-toggle')) // expand again
    await waitFor(() => expect(screen.queryByTestId('tool-icons-table')).not.toBeNull())
  })

  it('a failed config-path channel keeps the tool-icon table and only hides the edit entry (POO-551 review)', async () => {
    // The path channel is remote-eligible: a legacy server rejects it with
    // CHANNEL_NOT_FOUND. The mappings (local channel) must still land.
    makeApi({ failToolIconConfigPath: true })
    act(() => { store.set(committedSpaceKindAtom, 'enterprise') })
    renderPage()
    await screen.findByTestId('conversation-advanced-toggle')
    fireEvent.click(screen.getByTestId('conversation-advanced-toggle'))

    await waitFor(() => expect(screen.getByTestId('tool-icons-table').getAttribute('data-count')).toBe('1'))
    expect(editPopoverProps).toEqual([])
  })

  it('the edit entry receives the backend-returned config path (POO-551 review)', async () => {
    makeApi()
    act(() => { store.set(committedSpaceKindAtom, 'enterprise') })
    renderPage()
    await screen.findByTestId('conversation-advanced-toggle')
    fireEvent.click(screen.getByTestId('conversation-advanced-toggle'))

    await waitFor(() => expect(editPopoverProps.length).toBeGreaterThan(0))
    const secondaryAction = editPopoverProps[0]!.secondaryAction as { filePath: string }
    expect(secondaryAction.filePath).toBe('/tmp/polo-config/tool-icons/tool-icons.json')
  })
})

/**
 * USET-17 unit layer: the shortcuts page 「聊天输入」 rows follow the CURRENT
 * send key — Enter senders see「Enter 发送消息 / Shift+Enter 换行」， ⌘/Ctrl
 * senders see「⌘/Ctrl Enter 发送消息 / Enter 换行」.
 */
describe('ShortcutsPage chat-input group (POO-391 U3)', () => {
  it('shows Enter sends / Shift+Enter newline while the send key is enter', async () => {
    makeApi()
    store.set(inputSettingsAtom, { autoCapitalisation: false, sendMessageKey: 'enter', spellCheck: false })
    const { default: ShortcutsPage } = await import('../ShortcutsPage')
    const { ActionRegistryProvider } = await import('@/actions/registry')
    render(createElement(I18nextProvider, { i18n }, createElement(ActionRegistryProvider as unknown as (props: { children?: ReactElement }) => ReactElement, {}, createElement(ShortcutsPage as unknown as () => ReactElement))))

    const chatInputSection = screen.getByText('Chat Input').closest('section')!
    expect(chatInputSection.textContent).toContain('Send message')
    expect(chatInputSection.textContent).toContain('New line')
    const keys = Array.from(chatInputSection.querySelectorAll('kbd')).map(kbd => kbd.textContent)
    expect(keys[0]).toBe('Enter')
    expect(keys[1]).toBe('Shift')
    expect(keys[2]).toBe('Enter')
  })

  it('shows ⌘/Ctrl Enter sends / Enter newline after the send key switches — without remount', async () => {
    makeApi()
    store.set(inputSettingsAtom, { autoCapitalisation: false, sendMessageKey: 'cmd-enter', spellCheck: false })
    const { default: ShortcutsPage } = await import('../ShortcutsPage')
    const { ActionRegistryProvider } = await import('@/actions/registry')
    const { isMac } = await import('@/lib/platform')
    render(createElement(I18nextProvider, { i18n }, createElement(ActionRegistryProvider as unknown as (props: { children?: ReactElement }) => ReactElement, {}, createElement(ShortcutsPage as unknown as () => ReactElement))))

    const chatInputSection = screen.getByText('Chat Input').closest('section')!
    expect(chatInputSection.textContent).toContain('Send message')
    expect(chatInputSection.textContent).toContain('New line')
    const keys = Array.from(chatInputSection.querySelectorAll('kbd')).map(kbd => kbd.textContent)
    expect(keys[0]).toBe(isMac ? '⌘' : 'Ctrl')
    expect(keys[1]).toBe('Enter')
    expect(keys[2]).toBe('Enter')
  })
})
