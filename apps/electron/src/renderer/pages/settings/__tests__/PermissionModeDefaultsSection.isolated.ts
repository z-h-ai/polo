import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PermissionMode } from '@polo-ai/shared/agent/modes'

GlobalRegistrator.register()
setupI18n()

// POO-391 U7 (spec §3.6): the「AI 能自己做什么」section on the permissions
// page — reads the active workspace's permission defaults, writes them back
// optimistically through the existing workspace-settings RPC, blocks a
// Shift+Tab selection that would drop below 2 modes, reverts a failed save,
// and disappears entirely without an active workspace.
// POO-391 review-B (H1): the post-save refresh rides the app-level
// workspacePermissionDefaultsRefresherAtom (the settings tab renders outside
// AppShell's provider subtree), so these tests wire a run stub into the atom
// — no Provider, no function-bearing context value.

const getSettingsMock = mock(
  async (_workspaceId: string): Promise<{
    permissionMode?: PermissionMode
    cyclablePermissionModes?: PermissionMode[]
  } | null> => null,
)
const updateSettingMock = mock(
  async (_workspaceId: string, _key: string, _value: unknown) => {},
)
const refreshDefaultsMock = mock(async () => {})

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    getWorkspaceSettings: getSettingsMock,
    updateWorkspaceSetting: updateSettingMock,
  },
})

// H1: the context is stubbed to the single member the section still reads
// (the active workspace id); the refresh channel comes from the atom below.
let contextWorkspaceId: string | null = 'ws-1'
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: contextWorkspaceId }),
}))

const { cleanup, render, screen, waitFor } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { getDefaultStore } = await import('jotai')
const { workspacePermissionDefaultsRefresherAtom } = await import('@/atoms/app-settings')
const { default: PermissionModeDefaultsSection } = await import('../PermissionModeDefaultsSection')

function renderSection(activeWorkspaceId: string | null = 'ws-1') {
  contextWorkspaceId = activeWorkspaceId
  return render(
    createElement(I18nextProvider, {
      i18n,
      children: createElement(PermissionModeDefaultsSection),
    }),
  )
}

async function checkbox(mode: string) {
  // The row wrapper carries the testid; the checkbox button is inside.
  const row = await screen.findByTestId(`permission-cycle-${mode}`)
  const button = row.querySelector('button[role="checkbox"]')
  if (!button) throw new Error(`missing checkbox for ${mode}`)
  return button as HTMLElement
}

/** Radio cards render in MODE_ORDER: safe (Explore) / ask (Ask) / allow-all (Execute). */
function radio(mode: 'safe' | 'ask' | 'allow-all') {
  const root = screen.getByTestId('permission-mode-default')
  const radios = Array.from(root.querySelectorAll('button[role="radio"]')) as HTMLElement[]
  expect(radios).toHaveLength(3)
  return radios[mode === 'safe' ? 0 : mode === 'ask' ? 1 : 2]!
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  getSettingsMock.mockImplementation(async () => null)
  updateSettingMock.mockImplementation(async () => {})
  getSettingsMock.mockClear()
  updateSettingMock.mockClear()
  refreshDefaultsMock.mockClear()
  // H1: the refresh channel stub — the section calls `run` after a save.
  getDefaultStore().set(workspacePermissionDefaultsRefresherAtom, {
    run: () => { void refreshDefaultsMock() },
  })
})

afterEach(() => {
  cleanup()
  getDefaultStore().set(workspacePermissionDefaultsRefresherAtom, null)
})

describe('PermissionModeDefaultsSection (POO-391 U7)', () => {
  it('renders nothing without an active workspace and never reads settings', async () => {
    renderSection(null)

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByTestId('permission-mode-default')).toBeNull()
    expect(getSettingsMock).not.toHaveBeenCalled()
    expect(updateSettingMock).not.toHaveBeenCalled()
  })

  it('echoes the saved default mode and cyclable modes for the active workspace', async () => {
    getSettingsMock.mockImplementation(async () => ({
      permissionMode: 'ask',
      cyclablePermissionModes: ['safe', 'ask', 'allow-all'],
    }))
    renderSection('ws-1')

    expect(await screen.findByTestId('permission-mode-default')).toBeTruthy()
    await waitFor(() => expect(getSettingsMock).toHaveBeenCalledWith('ws-1'))

    // Saved default「变更前确认」is the checked radio card.
    await waitFor(() => expect(radio('ask').getAttribute('aria-checked')).toBe('true'))
    expect(radio('safe').getAttribute('aria-checked')).toBe('false')
    expect(radio('allow-all').getAttribute('aria-checked')).toBe('false')

    // All three Shift+Tab checkboxes checked, scope note under the title.
    for (const mode of ['safe', 'ask', 'allow-all']) {
      expect((await checkbox(mode)).getAttribute('aria-checked')).toBe('true')
    }
    expect(screen.getByText('Applies to all projects on this computer.')).toBeTruthy()
  })

  it('falls back to the shared constants when the workspace has no saved defaults', async () => {
    getSettingsMock.mockImplementation(async () => null)
    renderSection('ws-1')

    await screen.findByTestId('permission-mode-default')

    // Default mode = 完全访问 (Execute); cyclable = Explore + Execute.
    await waitFor(() => expect(radio('allow-all').getAttribute('aria-checked')).toBe('true'))
    expect(radio('safe').getAttribute('aria-checked')).toBe('false')
    expect(radio('ask').getAttribute('aria-checked')).toBe('false')
    expect((await checkbox('safe')).getAttribute('aria-checked')).toBe('true')
    expect((await checkbox('allow-all')).getAttribute('aria-checked')).toBe('true')
    expect((await checkbox('ask')).getAttribute('aria-checked')).toBe('false')
  })

  it('saving a new default writes the workspace and triggers the refresh channel', async () => {
    getSettingsMock.mockImplementation(async () => ({
      permissionMode: 'allow-all',
      cyclablePermissionModes: ['safe', 'allow-all'],
    }))
    renderSection('ws-1')
    await screen.findByTestId('permission-mode-default')
    await waitFor(() => expect(radio('allow-all').getAttribute('aria-checked')).toBe('true'))

    const user = userEvent.setup()
    await user.click(radio('ask'))

    // Optimistic flip first...
    await waitFor(() => expect(radio('ask').getAttribute('aria-checked')).toBe('true'))
    // ...then the write to the SAME workspace and the refresh.
    await waitFor(() =>
      expect(updateSettingMock).toHaveBeenCalledWith('ws-1', 'permissionMode', 'ask'),
    )
    await waitFor(() => expect(refreshDefaultsMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('permission-mode-save-error')).toBeNull()
  })

  it('blocks unchecking below 2 cyclable modes, keeps the value, and says why', async () => {
    getSettingsMock.mockImplementation(async () => ({
      permissionMode: 'allow-all',
      cyclablePermissionModes: ['safe', 'allow-all'],
    }))
    renderSection('ws-1')
    await screen.findByTestId('permission-mode-default')
    expect((await checkbox('safe')).getAttribute('aria-checked')).toBe('true')

    const user = userEvent.setup()
    await user.click(await checkbox('safe'))

    expect(await screen.findByTestId('permission-mode-min-error')).toBeTruthy()
    expect(screen.getByText('Keep at least 2 modes')).toBeTruthy()
    // No write, no revert — the checkbox stays checked.
    expect(updateSettingMock).not.toHaveBeenCalledWith('ws-1', 'cyclablePermissionModes', expect.anything())
    expect((await checkbox('safe')).getAttribute('aria-checked')).toBe('true')
    expect((await checkbox('allow-all')).getAttribute('aria-checked')).toBe('true')
  })

  it('reverts the optimistic change and shows the error when the save fails', async () => {
    getSettingsMock.mockImplementation(async () => ({
      permissionMode: 'allow-all',
      cyclablePermissionModes: ['safe', 'allow-all'],
    }))
    updateSettingMock.mockImplementation(async (_workspaceId, key) => {
      if (key === 'permissionMode') throw new Error('disk full')
    })
    renderSection('ws-1')
    await screen.findByTestId('permission-mode-default')
    await waitFor(() => expect(radio('allow-all').getAttribute('aria-checked')).toBe('true'))

    const user = userEvent.setup()
    await user.click(radio('ask'))

    expect(await screen.findByTestId('permission-mode-save-error')).toBeTruthy()
    expect(screen.getByText('Save failed; reverted.')).toBeTruthy()
    // Back to the saved value, refresh never fired.
    await waitFor(() => expect(radio('allow-all').getAttribute('aria-checked')).toBe('true'))
    expect(radio('ask').getAttribute('aria-checked')).toBe('false')
    expect(refreshDefaultsMock).not.toHaveBeenCalled()
  })
})
