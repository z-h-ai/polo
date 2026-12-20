/**
 * POO-391 U5 — the「通用」page proxy unsaved-changes guard + module draft
 * (isolated: electronAPI, theme, tab shell, toast and the settings UI
 * primitives are doubles; the leave-guard atoms, the confirm dialog and the
 * page itself are REAL).
 *
 * Proven contracts (USET-13):
 * - a clean form registers NO guard; making it dirty registers exactly one;
 *   cleaning it again (save success) or unmounting clears the guard (the
 *   settings tab can never deadlock);
 * - the guard intercepts all three leave kinds with a confirm dialog; a
 *   confirmed 放弃修改 discards the edits, clears the guard and REPLAYS the
 *   held leave (subpage switch / 返回 drill / settings tab close);
 * - 「继续编辑」(cancel) keeps the guard and the dirty form;
 * - the dirty form is parked in the module draft: after unmount + remount
 *   the edits are back WITH the unsaved bar (重置/保存); reset and a
 *   successful save clear the draft (a remount then shows the saved form).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement, type ReactElement, type ReactNode } from 'react'
import { getDefaultStore } from 'jotai'
import { I18nextProvider } from 'react-i18next'

GlobalRegistrator.register()
setupI18n()
await i18n.changeLanguage('en')

mock.module('@polo-ai/ui', () => ({
  Spinner: () => null,
}))
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title?: string }) => createElement('header', null, title),
}))
mock.module('@/components/ui/HeaderMenu', () => ({
  HeaderMenu: () => null,
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
mock.module('@/components/ui/button', () => ({
  Button: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', { type: 'button', ...props }, children),
}))
const navigateCalls: string[] = []
mock.module('@/lib/navigate', () => ({
  TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated',
  routes: { view: { settings: (subpage: string) => `/settings/${subpage}` } },
  navigate: (route: string) => { navigateCalls.push(route) },
}))
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => ({
    mode: 'system',
    colorTheme: 'default',
    font: 'system',
    setMode: mock(() => {}),
    setColorTheme: mock(() => {}),
    setFont: mock(() => {}),
  }),
}))
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => null,
  useAppShellContext: () => { throw new Error('no provider in this test') },
}))
const closeTabCalls: string[] = []
mock.module('@/context/TabShellContext', () => ({
  useOptionalTabShell: () => ({ closeTab: (tabId: string) => { closeTabCalls.push(tabId) } }),
  useTabShell: () => { throw new Error('no provider in this test') },
}))
const toastErrors: string[] = []
const toastSuccesses: string[] = []
mock.module('sonner', () => ({
  toast: {
    error: (message: string) => { toastErrors.push(message) },
    success: (message: string) => { toastSuccesses.push(message) },
  },
}))

// Interactive settings primitives: toggles flip, inputs type, rows/groups
// keep their text visible.
mock.module('@/components/settings', () => ({
  SettingsSection: ({ children, title }: { children?: ReactNode; title?: ReactNode }) =>
    createElement('section', null, createElement('h2', null, title), children),
  SettingsCard: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SettingsCardFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  SettingsRow: ({ children, description, label }: { children?: ReactNode; description?: ReactNode; label?: ReactNode }) =>
    createElement('div', null, createElement('div', null, label), createElement('div', null, description), children),
  SettingsToggle: ({
    checked,
    label,
    onCheckedChange,
  }: {
    checked: boolean
    label: ReactNode
    onCheckedChange: (checked: boolean) => void
  }) => createElement(
    'button',
    {
      type: 'button',
      'data-checked': String(checked),
      'data-testid': `toggle:${label}`,
      onClick: () => onCheckedChange(!checked),
    },
    'toggle',
  ),
  SettingsInput: ({
    label,
    onChange,
    value,
  }: {
    label: ReactNode
    onChange: (value: string) => void
    value: string
  }) => createElement('input', {
    'data-testid': `input:${label}`,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChange(event.target.value),
    value,
  }),
}))

const { cleanup, render, screen, waitFor, fireEvent, act } = await import('@testing-library/react')
const { default: AppSettingsPage } = await import('../AppSettingsPage')
const { settingsLeaveGuardAtom, settingsTabDrilledAtom } = await import('@/atoms/settings-navigation')
const { committedSpaceKindAtom, settingsTabSubpageAtom } = await import('@/atoms/tab-browser')

const store = getDefaultStore()

type ProxySettings = { enabled: boolean; httpProxy?: string; httpsProxy?: string; noProxy?: string }

let savedProxy: ProxySettings
let setNetworkProxyCalls: ProxySettings[]
let launchAtLoginFailure: boolean
const launchSetCalls: boolean[] = []
/** The login-item answer the page reads on mount (unsupported by default). */
const launchItem = { supported: false, enabled: false }

function setElectronApi(): void {
  ;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    getKeepAwakeWhileRunning: async () => false,
    getLaunchAtLogin: async () => ({ ...launchItem }),
    getNetworkProxySettings: async () => savedProxy,
    getRuntimeEnvironment: () => 'electron',
    resetSettingsDefaults: async () => {},
    setKeepAwakeWhileRunning: async () => {},
    setLaunchAtLogin: async (enabled: boolean) => {
      launchSetCalls.push(enabled)
      if (launchAtLoginFailure) throw new Error('login item exploded')
    },
    setNetworkProxySettings: async (settings: ProxySettings) => {
      setNetworkProxyCalls.push(settings)
      savedProxy = settings
    },
  }
}

function proxyToggle() {
  return screen.getByTestId('toggle:Use proxy')
}

async function renderPage(): Promise<void> {
  render(createElement(I18nextProvider, { i18n }, createElement(AppSettingsPage) as ReactElement))
  // Wait for hydration: the load promise resolved AND the post-hydration
  // commit (draft sync) landed.
  await screen.findByTestId('toggle:Use proxy')
  await act(async () => {})
}

/**
 * The module draft outlives the component BY DESIGN — reset it between tests
 * through the page itself: mount, discard any parked draft via 重置, unmount.
 */
async function clearModuleDraft(): Promise<void> {
  await renderPage()
  const reset = screen.queryByRole('button', { name: 'Reset' })
  if (reset) fireEvent.click(reset)
  cleanup()
  await act(async () => {})
}

beforeEach(async () => {
  savedProxy = { enabled: false }
  setNetworkProxyCalls = []
  launchAtLoginFailure = false
  launchSetCalls.length = 0
  launchItem.supported = false
  launchItem.enabled = false
  setElectronApi()
  store.set(settingsLeaveGuardAtom, null)
  store.set(committedSpaceKindAtom, null)
  store.set(settingsTabSubpageAtom, 'app')
  store.set(settingsTabDrilledAtom, false)
  closeTabCalls.length = 0
  navigateCalls.length = 0
  toastErrors.length = 0
  toastSuccesses.length = 0
  await clearModuleDraft()
})

afterEach(() => {
  cleanup()
  store.set(settingsLeaveGuardAtom, null)
})

async function makeDirty(): Promise<void> {
  await act(async () => {
    fireEvent.click(proxyToggle())
  })
  await act(async () => {})
}

function currentGuard(): unknown {
  return store.get(settingsLeaveGuardAtom)
}

describe('guard registration follows dirty state', () => {
  it('a clean form registers no guard', async () => {
    await renderPage()
    await act(async () => {})
    expect(currentGuard()).toBeNull()
  })

  it('making the form dirty registers the guard; cleaning it clears it', async () => {
    await renderPage()
    await makeDirty()
    expect(typeof currentGuard()).toBe('function')
    // A second edit keeps exactly one guard (no duplicates).
    await act(async () => {
      fireEvent.change(screen.getByTestId('input:HTTP Proxy'), { target: { value: 'http://proxy:8080' } })
    })
    await act(async () => {})
    expect(typeof currentGuard()).toBe('function')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    })
    await act(async () => {})
    expect(currentGuard()).toBeNull()
  })

  it('unmount clears the guard even while dirty (no settings-tab deadlock)', async () => {
    await renderPage()
    await makeDirty()
    expect(typeof currentGuard()).toBe('function')

    cleanup()
    await act(async () => {})
    expect(currentGuard()).toBeNull()
  })
})

describe('the guard asks and replays on 放弃修改', () => {
  it('kind "subpage": confirm discards and replays the switch through public navigation', async () => {
    await renderPage()
    await makeDirty()

    await act(async () => {
      ;(currentGuard() as (leave: { kind: string; subpage?: string }) => void)({ kind: 'subpage', subpage: 'appearance' })
    })
    expect(await screen.findByTestId('general-proxy-dirty-confirm')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    })
    await act(async () => {})

    expect(currentGuard()).toBeNull()
    // review-C: the replay goes through navigate(routes.view.settings(...))
    // — the host's public path — not a bare subpage-atom write.
    expect(navigateCalls).toEqual(['/settings/appearance'])
    expect(store.get(settingsTabSubpageAtom)).toBe('app')
    // Discarded: the form is back to the saved (proxy off) state.
    expect(proxyToggle().getAttribute('data-checked')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull()
  })

  it('kind "subpage" with an assistant-scope target inside a committed space does nothing', async () => {
    // The host ignores assistant-scope rows once inside a committed space —
    // the guard's replay must match that, not navigate out of the space.
    store.set(committedSpaceKindAtom, 'personal')
    await renderPage()
    await makeDirty()

    await act(async () => {
      ;(currentGuard() as (leave: { kind: string; subpage?: string }) => void)({ kind: 'subpage', subpage: 'preferences' })
    })
    expect(await screen.findByTestId('general-proxy-dirty-confirm')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    })
    await act(async () => {})

    expect(currentGuard()).toBeNull()
    expect(navigateCalls).toEqual([])
    expect(store.get(settingsTabSubpageAtom)).toBe('app')
  })

  it('kind "back": confirm discards and un-drills the compact settings tab', async () => {
    await renderPage()
    await makeDirty()
    store.set(settingsTabDrilledAtom, true)

    await act(async () => {
      ;(currentGuard() as (leave: { kind: string }) => void)({ kind: 'back' })
    })
    expect(await screen.findByTestId('general-proxy-dirty-confirm')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    })
    await act(async () => {})

    expect(currentGuard()).toBeNull()
    expect(store.get(settingsTabDrilledAtom)).toBe(false)
  })

  it('kind "close": confirm discards and replays closeTab("settings")', async () => {
    await renderPage()
    await makeDirty()

    await act(async () => {
      ;(currentGuard() as (leave: { kind: string }) => void)({ kind: 'close' })
    })
    expect(await screen.findByTestId('general-proxy-dirty-confirm')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    })
    await act(async () => {})

    expect(currentGuard()).toBeNull()
    expect(closeTabCalls).toEqual(['settings'])
  })

  it('放弃修改 clears the parked draft across a remount (the edits do not come back)', async () => {
    await renderPage()
    await makeDirty()

    await act(async () => {
      ;(currentGuard() as (leave: { kind: string; subpage?: string }) => void)({ kind: 'subpage', subpage: 'appearance' })
    })
    expect(await screen.findByTestId('general-proxy-dirty-confirm')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    })
    await act(async () => {})

    cleanup()
    await act(async () => {})

    // The discard cleared the module draft: the fresh mount shows the saved
    // form, no unsaved bar, no guard (review-C 测试补缺).
    await renderPage()
    expect(proxyToggle().getAttribute('data-checked')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull()
    expect(currentGuard()).toBeNull()
  })

  it('Esc (dismiss) cancels: no replay, the guard and the dirty form stay', async () => {
    await renderPage()
    await makeDirty()

    await act(async () => {
      ;(currentGuard() as (leave: { kind: string; subpage?: string }) => void)({ kind: 'subpage', subpage: 'appearance' })
    })
    const dialog = await screen.findByTestId('general-proxy-dirty-confirm')
    await act(async () => {
      fireEvent.keyDown(dialog, { key: 'Escape' })
    })
    await act(async () => {})

    // Nothing left: guard held, no navigation traffic, edits intact.
    expect(screen.queryByTestId('general-proxy-dirty-confirm')).toBeNull()
    expect(typeof currentGuard()).toBe('function')
    expect(navigateCalls).toEqual([])
    expect(store.get(settingsTabSubpageAtom)).toBe('app')
    expect(proxyToggle().getAttribute('data-checked')).toBe('true')
    expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy()
  })

  it('cancel (继续编辑) keeps the guard and the dirty form — nothing leaves', async () => {
    await renderPage()
    await makeDirty()

    await act(async () => {
      ;(currentGuard() as (leave: { kind: string; subpage?: string }) => void)({ kind: 'subpage', subpage: 'appearance' })
    })
    expect(await screen.findByTestId('general-proxy-dirty-confirm')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    })
    await act(async () => {})

    expect(typeof currentGuard()).toBe('function')
    expect(store.get(settingsTabSubpageAtom)).toBe('app')
    expect(proxyToggle().getAttribute('data-checked')).toBe('true')
    expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy()
  })
})

describe('launch-at-login row (uses the failure/toast scaffolding)', () => {
  it('renders when the platform is supported and writes through on toggle', async () => {
    launchItem.supported = true
    await renderPage()
    expect(screen.getByTestId('general-launch-at-login')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle:Launch at login'))
    })
    await waitFor(() => {
      expect(launchSetCalls).toEqual([true])
    })
    // Optimistic flip sticks (the double did not fail).
    expect(screen.getByTestId('toggle:Launch at login').getAttribute('data-checked')).toBe('true')
    expect(toastErrors).toEqual([])
  })

  it('stays hidden on an unsupported platform', async () => {
    await renderPage()
    expect(screen.queryByTestId('general-launch-at-login')).toBeNull()
    expect(screen.queryByTestId('toggle:Launch at login')).toBeNull()
  })

  it('a failed write flips the switch back and toasts launchAtLoginFailed', async () => {
    launchItem.supported = true
    launchAtLoginFailure = true
    await renderPage()

    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle:Launch at login'))
    })
    await waitFor(() => {
      expect(screen.getByTestId('toggle:Launch at login').getAttribute('data-checked')).toBe('false')
    })
    expect(launchSetCalls).toEqual([true])
    expect(toastErrors).toEqual(["Couldn't change launch-at-login; try again later."])
  })
})

describe('the module draft survives the tab switch', () => {
  it('a parked draft is restored on remount WITH the unsaved bar', async () => {
    await renderPage()
    await makeDirty()
    cleanup()
    await act(async () => {})

    await renderPage()
    expect(proxyToggle().getAttribute('data-checked')).toBe('true')
    expect(typeof currentGuard()).toBe('function')
    expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('重置 clears the draft (a remount shows the saved form)', async () => {
    await renderPage()
    await makeDirty()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    })
    await act(async () => {})
    cleanup()
    await act(async () => {})

    await renderPage()
    expect(proxyToggle().getAttribute('data-checked')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull()
  })

  it('a successful save clears the draft and the guard', async () => {
    await renderPage()
    await makeDirty()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    })
    await waitFor(() => {
      expect(setNetworkProxyCalls).toEqual([{ enabled: true }])
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    })
    await act(async () => {})
    expect(currentGuard()).toBeNull()

    cleanup()
    await act(async () => {})
    await renderPage()
    expect(proxyToggle().getAttribute('data-checked')).toBe('true')
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('a FAILED load does not wipe the parked draft (a later healthy mount restores it)', async () => {
    await renderPage()
    await makeDirty()
    cleanup()
    await act(async () => {})

    // Break the reads: loadSettings throws, form/saved stay empty, and the
    // draft sync must not run — otherwise the empty EMPTY↔EMPTY comparison
    // would clear the parked edits (review-C).
    ;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.getNetworkProxySettings = async () => {
      throw new Error('config read exploded')
    }
    await renderPage()
    expect(proxyToggle().getAttribute('data-checked')).toBe('false')
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull()

    cleanup()
    await act(async () => {})

    // Heal and remount: the parked edits are still there, with the unsaved bar.
    setElectronApi()
    await renderPage()
    expect(proxyToggle().getAttribute('data-checked')).toBe('true')
    expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy()
  })
})
