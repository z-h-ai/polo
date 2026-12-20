/**
 * POO-391 U2 · NotificationsSettingsPage (isolated happy-dom render).
 * Proven contracts (USET-10 unit layer):
 *
 * - on a device without system notifications both switches render disabled
 *   and the unsupported notice is shown;
 * - a failed config write reverts the switch to the persisted state, fires
 *   the generic save-failure toast and sends neither atom mirror nor
 *   confirmation notification;
 * - turning desktop notifications on (off → on) saves, mirrors the new state
 *   into notificationsEnabledAtom and fires exactly one confirmation
 *   notification with the UI-language copy and empty navigation ids;
 * - the sound switch writes through the sound channel (and reverts on
 *   failure).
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

GlobalRegistrator.register()
setupI18n()

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { default: NotificationsSettingsPage } = await import('../NotificationsSettingsPage')
const { notificationsEnabledAtom } = await import('@/atoms/app-settings')

interface HarnessState {
  supported: boolean
  desktop: boolean
  sound: boolean
  failNextWrite: boolean
}

interface HarnessCalls {
  setDesktop: number
  setSound: number
  shown: Array<{ title: string; body: string; workspaceId: string; sessionId: string }>
}

function makeApi(options: { supported?: boolean; desktop?: boolean; sound?: boolean } = {}): { state: HarnessState; calls: HarnessCalls } {
  const state: HarnessState = {
    supported: options.supported ?? true,
    desktop: options.desktop ?? true,
    sound: options.sound ?? true,
    failNextWrite: false,
  }
  const calls: HarnessCalls = { setDesktop: 0, setSound: 0, shown: [] }
  const write = (apply: () => void) => {
    // A failed write persists nothing — the page must flip the switch back.
    if (state.failNextWrite) {
      state.failNextWrite = false
      throw new Error('config store down')
    }
    apply()
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getNotificationSupport: async () => state.supported,
      getNotificationsEnabled: async () => state.desktop,
      setNotificationsEnabled: async (enabled: boolean) => {
        write(() => { state.desktop = enabled })
        calls.setDesktop += 1
      },
      getNotificationSoundEnabled: async () => state.sound,
      setNotificationSoundEnabled: async (enabled: boolean) => {
        write(() => { state.sound = enabled })
        calls.setSound += 1
      },
      showNotification: async (title: string, body: string, workspaceId: string, sessionId: string) => {
        calls.shown.push({ title, body, workspaceId, sessionId })
      },
      isChannelAvailable: () => true,
    },
  })
  return { state, calls }
}

function renderPage() {
  const Page = NotificationsSettingsPage as unknown as () => ReactElement
  return render(createElement(I18nextProvider, { i18n }, createElement(Page)))
}

function switchOf(testid: string): HTMLElement {
  return screen.getByTestId(testid).querySelector('[role="switch"]') as HTMLElement
}

// The jotai default store is a file-wide singleton; pin the atom before each
// test so assertions start from a known state.
const store = getDefaultStore()

beforeEach(async () => {
  await i18n.changeLanguage('en')
  toasts.length = 0
  store.set(notificationsEnabledAtom, false)
})

afterEach(cleanup)

describe('NotificationsSettingsPage (POO-391 U2)', () => {
  it('disables both switches and shows the unsupported notice on devices without system notifications', async () => {
    makeApi({ supported: false })
    renderPage()

    const notice = await screen.findByTestId('notifications-unsupported')
    expect(notice.textContent).toContain("This device doesn't support system notifications.")
    for (const testid of ['notifications-desktop-toggle', 'notifications-sound-toggle']) {
      const element = switchOf(testid)
      expect(element).toBeTruthy()
      expect((element as HTMLButtonElement).disabled).toBe(true)
    }
  })

  it('a failed desktop-toggle write reverts the switch, toasts the generic save-failure copy and sends no confirmation', async () => {
    const { state, calls } = makeApi({ desktop: false })
    renderPage()

    const desktopSwitch = () => switchOf('notifications-desktop-toggle')
    await waitFor(() => expect(desktopSwitch().getAttribute('aria-checked')).toBe('false'))

    state.failNextWrite = true
    fireEvent.click(desktopSwitch())

    await waitFor(() => expect(toasts).toEqual(['error:Save failed; reverted.']))
    expect(desktopSwitch().getAttribute('aria-checked')).toBe('false') // back to the persisted state
    expect(store.get(notificationsEnabledAtom)).toBe(false) // no atom mirror for a failed write
    expect(calls.shown.length).toBe(0) // and no confirmation notification
  })

  it('turning desktop notifications on saves, mirrors the atom and fires the UI-language confirmation once', async () => {
    const { calls } = makeApi({ desktop: false })
    renderPage()

    const desktopSwitch = () => switchOf('notifications-desktop-toggle')
    await waitFor(() => expect(desktopSwitch().getAttribute('aria-checked')).toBe('false'))

    fireEvent.click(desktopSwitch())

    await waitFor(() => expect(calls.shown.length).toBe(1))
    expect(calls.setDesktop).toBe(1)
    expect(desktopSwitch().getAttribute('aria-checked')).toBe('true')
    expect(store.get(notificationsEnabledAtom)).toBe(true) // chat surfaces gate on this immediately
    expect(calls.shown[0]).toEqual({
      title: 'Notifications on',
      body: 'AI will notify you here when it finishes a task or needs you.',
      workspaceId: '',
      sessionId: '',
    })
    await waitFor(() => expect(calls.shown.length).toBe(1)) // exactly one — no double-fire
  })

  it('the sound switch writes through the sound channel and reverts on failure', async () => {
    const { state, calls } = makeApi({ sound: true })
    renderPage()

    const soundSwitch = () => switchOf('notifications-sound-toggle')
    await waitFor(() => expect(soundSwitch().getAttribute('aria-checked')).toBe('true'))

    fireEvent.click(soundSwitch())
    await waitFor(() => expect(calls.setSound).toBe(1))
    expect(soundSwitch().getAttribute('aria-checked')).toBe('false')

    state.failNextWrite = true
    fireEvent.click(soundSwitch())
    await waitFor(() => expect(toasts).toEqual(['error:Save failed; reverted.']))
    expect(soundSwitch().getAttribute('aria-checked')).toBe('false') // reverted to the persisted state
  })

  it('renders the toggles in the shipped Chinese copy', async () => {
    makeApi()
    renderPage()
    await screen.findByTestId('notifications-desktop-toggle')
    await act(async () => { await i18n.changeLanguage('zh-Hans') })
    expect(screen.getByTestId('notifications-desktop-toggle').textContent).toContain('桌面通知')
    expect(screen.getByTestId('notifications-desktop-toggle').textContent).toContain('只在窗口不在前台时弹出')
    expect(screen.getByTestId('notifications-sound-toggle').textContent).toContain('通知声音')
  })
})
