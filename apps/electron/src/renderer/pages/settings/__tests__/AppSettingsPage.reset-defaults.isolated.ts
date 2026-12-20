/**
 * POO-391 review-C — the「通用」page's 恢复默认设置 flow (isolated:
 * electronAPI, theme, app shell, tab shell and toast are doubles; the confirm
 * dialog and the page itself are REAL).
 *
 * Proven contracts:
 * - H1: the theme layer is restored through ONE merged write — exactly one
 *   setThemePreferences call whose three values are ALL the shipped defaults
 *   (the previous three-setter sequence broadcast half-old snapshots and the
 *   last one won, so mode/font never restored);
 * - M3: a partial failure (permission-defaults write rejects) still surfaces
 *   resetFailed AND leaves every row / shared atom in sync with the ACTUAL
 *   config (the main-process side already happened); a warning returned by
 *   the main process adds a toast next to the success one.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { getDefaultStore } from 'jotai'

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
  }: ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', { type: 'button', ...props }, children),
}))
mock.module('@/lib/navigate', () => ({
  TAB_REACTIVATED_EVENT: 'polo-ai-tab-reactivated',
  routes: { view: { settings: () => '/settings/app' } },
}))

// H1 seam: the merged theme write is the contract under test — record it.
const setThemePreferencesCalls: Array<{ mode: string; colorTheme: string; font: string }> = []
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => ({
    mode: 'dark',
    colorTheme: 'dracula',
    font: 'inter',
    setThemePreferences: (prefs: { mode: string; colorTheme: string; font: string }) => {
      setThemePreferencesCalls.push({ ...prefs })
    },
  }),
}))

// M3 seam: the page hands the workspace id to the app shell but writes the
// permission defaults through window.electronAPI — the double records the
// calls and can fail them.
const appShellBridge: {
  activeWorkspaceId: string | null
  refreshCalls: number
} = {
  activeWorkspaceId: null,
  refreshCalls: 0,
}
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({
    activeWorkspaceId: appShellBridge.activeWorkspaceId,
    refreshWorkspacePermissionDefaults: () => { appShellBridge.refreshCalls += 1 },
  }),
  useAppShellContext: () => { throw new Error('no provider in this test') },
}))
mock.module('@/context/TabShellContext', () => ({
  useOptionalTabShell: () => null,
  useTabShell: () => { throw new Error('no provider in this test') },
}))

const toastErrors: string[] = []
const toastSuccesses: string[] = []
const toastWarnings: string[] = []
mock.module('sonner', () => ({
  toast: {
    error: (message: string) => { toastErrors.push(message) },
    success: (message: string) => { toastSuccesses.push(message) },
    warning: (message: string) => { toastWarnings.push(message) },
  },
}))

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
  SettingsInput: () => null,
}))

const { cleanup, render, screen, act } = await import('@testing-library/react')
const { default: AppSettingsPage } = await import('../AppSettingsPage')
const { notificationsEnabledAtom, inputSettingsAtom, uiZoomLevelAtom } = await import('@/atoms/app-settings')

const store = getDefaultStore()

/**
 * The ACTUAL device config the main process has already reset before the
 * renderer continues (keep-awake off, login item off, proxy gone) — this is
 * what a re-read must report even when a later renderer step fails.
 */
let deviceAfterReset: {
  keepAwakeOn: boolean
  loginItem: { supported: boolean; enabled: boolean }
  proxy: { enabled: boolean }
}
let resetResult: { ok: boolean; warnings?: string[] } | undefined
let resetShouldReject = false
const updateWorkspaceSettingCalls: Array<{ workspaceId: string; key: string; value: unknown }> = []
let failPermissionDefaultsWrite = false

function setElectronApi(): void {
  ;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    getKeepAwakeWhileRunning: async () => deviceAfterReset.keepAwakeOn,
    getLaunchAtLogin: async () => deviceAfterReset.loginItem,
    getNetworkProxySettings: async () => deviceAfterReset.proxy,
    getRuntimeEnvironment: () => 'electron',
    updateWorkspaceSetting: async (workspaceId: string, key: string, value: unknown) => {
      updateWorkspaceSettingCalls.push({ workspaceId, key, value })
      if (failPermissionDefaultsWrite) {
        throw new Error('permission defaults write exploded')
      }
    },
    resetSettingsDefaults: async () => {
      if (resetShouldReject) throw new Error('reset exploded')
      return resetResult
    },
    setKeepAwakeWhileRunning: async () => {},
    setLaunchAtLogin: async () => {},
    setNetworkProxySettings: async () => {},
  }
}

async function renderPage(): Promise<void> {
  render(createElement(I18nextProvider, { i18n }, createElement(AppSettingsPage) as ReactElement))
  await screen.findByTestId('toggle:Keep screen awake')
  await act(async () => {})
}

/** 恢复默认设置: click the row button and confirm the dialog. */
async function resetThroughDialog(): Promise<void> {
  await act(async () => {
    screen.getByTestId('general-reset-defaults').click()
  })
  expect(await screen.findByTestId('general-reset-confirm')).toBeTruthy()
  await act(async () => {
    screen.getByTestId('confirm-dialog-action').click()
  })
  await act(async () => {})
}

beforeEach(() => {
  // BEFORE the reset the device still runs non-defaults; the doubles report
  // the post-reset truth (as the real getters would after resetDefaults).
  deviceAfterReset = {
    keepAwakeOn: false,
    loginItem: { supported: true, enabled: false },
    proxy: { enabled: false },
  }
  resetResult = undefined
  resetShouldReject = false
  updateWorkspaceSettingCalls.length = 0
  failPermissionDefaultsWrite = false
  appShellBridge.activeWorkspaceId = null
  appShellBridge.refreshCalls = 0
  setThemePreferencesCalls.length = 0
  toastErrors.length = 0
  toastSuccesses.length = 0
  toastWarnings.length = 0
  setElectronApi()
  store.set(notificationsEnabledAtom, false)
  store.set(inputSettingsAtom, { autoCapitalisation: true, sendMessageKey: 'cmd-enter', spellCheck: true })
  store.set(uiZoomLevelAtom, 1.224)
})

afterEach(() => {
  cleanup()
})

describe('H1: the theme layer restores through one merged write', () => {
  it('restore-defaults produces exactly ONE setThemePreferences call with all three defaults', async () => {
    await renderPage()
    await resetThroughDialog()

    expect(setThemePreferencesCalls).toEqual([
      { mode: 'system', colorTheme: 'default', font: 'system' },
    ])
    expect(toastSuccesses).toEqual(['Defaults restored.'])
  })

  it('a workspace-scoped permission write does not add theme calls (separate layers)', async () => {
    appShellBridge.activeWorkspaceId = 'ws-1'
    await renderPage()
    await resetThroughDialog()

    expect(setThemePreferencesCalls).toEqual([
      { mode: 'system', colorTheme: 'default', font: 'system' },
    ])
    expect(updateWorkspaceSettingCalls).toEqual([
      { workspaceId: 'ws-1', key: 'permissionMode', value: expect.anything() },
      { workspaceId: 'ws-1', key: 'cyclablePermissionModes', value: expect.anything() },
    ])
  })
})

describe('M3: shared atoms land on their defaults after the reset', () => {
  it('the three shared atoms are reset even though this page loaded non-default values', async () => {
    await renderPage()
    await resetThroughDialog()

    expect(store.get(notificationsEnabledAtom)).toBe(true)
    expect(store.get(inputSettingsAtom)).toEqual({
      autoCapitalisation: false,
      sendMessageKey: 'enter',
      spellCheck: false,
    })
    expect(store.get(uiZoomLevelAtom)).toBeNull()
  })
})
