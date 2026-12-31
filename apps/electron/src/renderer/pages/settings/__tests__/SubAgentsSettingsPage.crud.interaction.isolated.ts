import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  SubAgentDeleteRequest,
  SubAgentListResult,
  SubAgentSaveRequest,
  SubAgentSaveResult,
  SubAgentSetEnabledRequest,
  SubAgentSummary,
} from '../../../../shared/sub-agent-types'

// Runs in its OWN bun process (isolated suite); nothing touches disk — the
// whole data seam is the window.electronAPI quartet stubbed below.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// ── heavy host components: stub to the page's contract ──────────────────────
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title: string }) => createElement('div', null, title),
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
mock.module('@polo-ai/ui', () => ({
  Spinner: () => createElement('span', { 'data-testid': 'spinner' }),
}))
// Radix Switch needs a browser pointer pipeline happy-dom only partially
// provides; the page treats it as a checked/onCheckedChange passthrough, so a
// plain switch-role button keeps the interaction tests on the page's logic.
// keyDown→toggle mirrors a native <button>'s Space/Enter activation (审查 R2
// 的键盘可达性正是挂在这一点上；happy-dom 不为合成的 keyDown 触发原生
// activation 行为，所以由 stub 显式模拟).
mock.module('@/components/ui/switch', () => ({
  Switch: ({ checked, onCheckedChange, 'aria-label': ariaLabel }: {
    checked: boolean
    onCheckedChange: (checked: boolean) => void
    'aria-label'?: string
  }) => createElement('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked,
    'aria-label': ariaLabel,
    onClick: () => onCheckedChange(!checked),
    onKeyDown: (event: { key: string }) => {
      if (event.key === ' ' || event.key === 'Enter') onCheckedChange(!checked)
    },
  }),
}))

// ── window.electronAPI seam (the C5a quartet) ───────────────────────────────
const listMock = mock(async (): Promise<SubAgentListResult> => emptyList())
const saveMock = mock(async (_request: SubAgentSaveRequest): Promise<SubAgentSaveResult> => {
  throw new Error('not wired in this test')
})
const setEnabledMock = mock(async (_request: SubAgentSetEnabledRequest): Promise<SubAgentSaveResult> => {
  throw new Error('not wired in this test')
})
const deleteMock = mock(async (_request: SubAgentDeleteRequest): Promise<{ revision: number }> => {
  throw new Error('not wired in this test')
})

function emptyList(): SubAgentListResult {
  return { official: [], user: [], revision: 0, storeState: 'ok' }
}

function codedError(code: string): Error {
  // Same carriage the hook suite uses: the code rides INSIDE the message the
  // context bridge delivers; readRpcErrorCode decodes it.
  const error = new Error(`polo-rpc-code:${code}:stub`)
  ;(error as { code?: string }).code = code
  return error
}

const officialEntry = (name: string): SubAgentSummary => ({
  id: 'ag-official0',
  name,
  description: 'Find facts: where things are, whether they exist, what the text says.',
  tier: 'runner',
  tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
  brief: 'Scout brief.',
  enabled: true,
  source: 'builtin',
  createdAt: 0,
  shadowed: false,
})

const userEntry = (overrides: Partial<SubAgentSummary> = {}): SubAgentSummary => ({
  id: 'usr_abcdef0123',
  name: 'Contract checker',
  description: 'Checks contracts against the same checklist',
  tier: 'gatekeeper',
  tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls'] },
  brief: 'Check every contract against the checklist.',
  enabled: true,
  source: 'user',
  createdAt: 1_700_000_000_000,
  shadowed: false,
  ...overrides,
})

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    subAgentsList: listMock,
    subAgentsSave: saveMock,
    subAgentsSetEnabled: setEnabledMock,
    subAgentsDelete: deleteMock,
  },
})

const { cleanup, render, screen, fireEvent, waitFor, act } = await import('@testing-library/react')
const { default: SubAgentsSettingsPage } = await import('../SubAgentsSettingsPage')

function renderPage() {
  return render(createElement(I18nextProvider, { i18n }, createElement(SubAgentsSettingsPage)))
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  listMock.mockImplementation(async () => emptyList())
  listMock.mockClear()
  saveMock.mockClear()
  setEnabledMock.mockClear()
  deleteMock.mockClear()
})

afterEach(() => {
  cleanup()
  try {
    jest.useRealTimers()
  } catch {
    // already real
  }
})

describe('SubAgentsSettingsPage — list', () => {
  it('renders both groups; official rows carry no toggle and open the read-only view', async () => {
    listMock.mockImplementation(async () => ({
      official: [officialEntry('Scout')],
      user: [userEntry()],
      revision: 2,
      storeState: 'ok',
    }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-official-row-ag-official0')).toBeTruthy())

    // User row first, official second (U2-A ordering). The opener is a real
    // <button> inside the row container (审查 R2).
    const rows = screen.getAllByRole('button').filter(el => el.getAttribute('data-testid')?.includes('-row-'))
    expect(rows[0]!.getAttribute('data-testid')).toBe('sub-agents-user-row-usr_abcdef0123-open')
    expect(rows[0]!.tagName).toBe('BUTTON')

    // Official row: no switch inside, click opens the read-only view.
    const officialRow = screen.getByTestId('sub-agents-official-row-ag-official0')
    expect(officialRow.querySelector('[role="switch"]')).toBeNull()
    fireEvent.click(screen.getByTestId('sub-agents-official-row-ag-official0-open'))
    expect(screen.getByTestId('sub-agents-official-view')).toBeTruthy()
    expect(screen.getByText('Provided by Polo — cannot be modified')).toBeTruthy()
    // No write entries anywhere in the view.
    expect(screen.queryByTestId('sub-agents-save')).toBeNull()
    expect(screen.queryByTestId('sub-agents-delete')).toBeNull()
    fireEvent.click(screen.getByTestId('sub-agents-back'))
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
  })

  it('storeState non-ok renders the whole page read-only: no create button, no toggles', async () => {
    listMock.mockImplementation(async () => ({
      official: [officialEntry('Scout')],
      user: [userEntry()],
      revision: 2,
      storeState: 'unusable',
    }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-store-unusable')).toBeTruthy())
    expect(screen.queryByTestId('sub-agents-create')).toBeNull()
    expect(screen.queryByTestId('sub-agents-create-empty')).toBeNull()
    expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123').querySelector('[role="switch"]')).toBeNull()
    // Official rows stay viewable.
    fireEvent.click(screen.getByTestId('sub-agents-official-row-ag-official0-open'))
    expect(screen.getByTestId('sub-agents-official-view')).toBeTruthy()
  })

  it('a toggle on a user row rides set-enabled and surfaces coded failures', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 1, user: [userEntry()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
    setEnabledMock.mockImplementation(async (request) => {
      expect(request).toEqual({ id: 'usr_abcdef0123', enabled: false, expectedRevision: 1 })
      return { ok: true, agent: userEntry({ enabled: false }), revision: 2 }
    })
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123').querySelector('[role="switch"]')!)
    await waitFor(() => expect(setEnabledMock).toHaveBeenCalledTimes(1))
  })

  it('keyboard Space on the row switch toggles WITHOUT opening the editor (审查 R2)', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 1, user: [userEntry()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
    setEnabledMock.mockImplementation(async (request) => {
      expect(request).toEqual({ id: 'usr_abcdef0123', enabled: false, expectedRevision: 1 })
      return { ok: true, agent: userEntry({ enabled: false }), revision: 2 }
    })
    // Space on the SWITCH toggles. Pre-fix the row container swallowed any
    // descendant Enter/Space into onOpen (setEnabled stayed at 0 calls) —
    // the switch is now a SIBLING of the opener button, so its keyboard
    // events cannot reach the open path.
    fireEvent.keyDown(
      screen.getByTestId('sub-agents-user-row-usr_abcdef0123-toggle').querySelector('[role="switch"]')!,
      { key: ' ' },
    )
    await waitFor(() => expect(setEnabledMock).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('sub-agents-form')).toBeNull()

    // The row container itself carries no keyboard open path anymore either.
    fireEvent.keyDown(screen.getByTestId('sub-agents-user-row-usr_abcdef0123'), { key: 'Enter' })
    fireEvent.keyDown(screen.getByTestId('sub-agents-user-row-usr_abcdef0123'), { key: ' ' })
    expect(screen.queryByTestId('sub-agents-form')).toBeNull()
    expect(setEnabledMock).toHaveBeenCalledTimes(1)

    // Opening stays keyboard-reachable: the opener is a native <button>
    // (browser Enter/Space activation) and responds to click.
    expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123-open').tagName).toBe('BUTTON')
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123-open'))
    expect(screen.getByTestId('sub-agents-form')).toBeTruthy()
  })

  it('a coded toggle failure raises the writeError banner; it closes on X and auto-dismisses on the undo window (审查 R1 横幅同尺)', async () => {
    jest.useFakeTimers()
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 1, user: [userEntry()] }))
    renderPage()
    await act(async () => {})
    setEnabledMock.mockImplementation(async () => {
      throw codedError('SUB_AGENTS_OFFLINE_READ_ONLY')
    })
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123').querySelector('[role="switch"]')!)
    await act(async () => {})
    expect(screen.getByTestId('sub-agents-banner').textContent).toContain('offline read-only')

    // Manual close (the X button sits next to the alert, aria-labelled).
    fireEvent.click(screen.getByLabelText('Close'))
    expect(screen.queryByTestId('sub-agents-banner')).toBeNull()

    // A fresh failure auto-dismisses after the same window as the undo bar.
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123').querySelector('[role="switch"]')!)
    await act(async () => {})
    expect(screen.getByTestId('sub-agents-banner')).toBeTruthy()
    act(() => {
      jest.advanceTimersByTime(8000)
    })
    expect(screen.queryByTestId('sub-agents-banner')).toBeNull()
  })
})

describe('SubAgentsSettingsPage — create/edit form', () => {
  it('defaults to strong model + read-only four; ticking risk tools shows the note; save stores the explicit custom list', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-create')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-create'))
    expect(screen.getByTestId('sub-agents-form')).toBeTruthy()

    // U7-A defaults: strong selected, read-only four ticked, risk three unticked.
    expect(screen.getByTestId('sub-agents-tier-strong').querySelector('[aria-checked="true"]')).toBeTruthy()
    expect(screen.getByTestId('sub-agents-tier-fast').querySelector('[aria-checked="false"]')).toBeTruthy()
    for (const kind of ['read', 'grep', 'find', 'ls']) {
      expect(screen.getByTestId(`sub-agents-tool-${kind}`).getAttribute('aria-checked')).toBe('true')
    }
    for (const kind of ['edit', 'write', 'bash']) {
      expect(screen.getByTestId(`sub-agents-tool-${kind}`).getAttribute('aria-checked')).toBe('false')
    }
    expect(screen.queryByTestId('sub-agents-risk-note')).toBeNull()

    // Tick the three risk tools → the consequence note appears above the group.
    for (const kind of ['edit', 'write', 'bash']) {
      fireEvent.click(screen.getByTestId(`sub-agents-tool-${kind}`))
    }
    expect(screen.getByTestId('sub-agents-risk-note').textContent).toContain('It can change files in your working directory')

    // Fill the three required fields, then save: ALWAYS {mode:'custom'} (seven
    // ticked too), canonical tool order, revision 0, enabled true.
    fireEvent.change(screen.getByPlaceholderText('e.g. Contract checker'), { target: { value: 'Weekly reporter' } })
    fireEvent.change(screen.getByPlaceholderText('e.g. Checks every contract against the same checklist and flags gaps and risks'), { target: { value: 'Turns a week of sessions into a report' } })
    fireEvent.change(screen.getByPlaceholderText('Describe how it should work every time: the steps to follow, what to look at, and what to hand back.'), { target: { value: 'Collect the week\'s sessions and fill the template.' } })

    const savedAgent = userEntry({ id: 'usr_newagent001', name: 'Weekly reporter', description: 'Turns a week of sessions into a report', brief: 'Collect the week\'s sessions and fill the template.', tools: { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'] } })
    saveMock.mockImplementation(async (request) => {
      expect(request.id).toBeUndefined()
      expect(request.expectedRevision).toBe(0)
      expect(request.enabled).toBe(true)
      expect(request.tier).toBe('gatekeeper')
      // No mode:'all' folding — the explicit list, canonical order.
      expect(request.tools).toEqual({ mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'] })
      return { ok: true, agent: savedAgent, revision: 1 }
    })
    fireEvent.click(screen.getByTestId('sub-agents-save'))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))

    // Back on the list, patched locally WITHOUT a refetch.
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_newagent001')).toBeTruthy())
    expect(listMock).toHaveBeenCalledTimes(1)
  })

  it('missing required fields render per-field copy and send no request', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-create')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-create'))
    fireEvent.click(screen.getByTestId('sub-agents-save'))
    await waitFor(() => expect(screen.getByText('Give it a name first.')).toBeTruthy())
    expect(screen.getByText('Write a one-line description so the main agent knows when to use it.')).toBeTruthy()
    expect(screen.getByText('Describe how it should work — otherwise it won\'t know what to do.')).toBeTruthy()
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('a reserved name from the effective official roster blocks the save with the reserved copy', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), official: [officialEntry('Scout')] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-create')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-create'))
    fireEvent.change(screen.getByPlaceholderText('e.g. Contract checker'), { target: { value: 'Scout' } })
    fireEvent.change(screen.getByPlaceholderText('e.g. Checks every contract against the same checklist and flags gaps and risks'), { target: { value: 'x' } })
    fireEvent.change(screen.getByPlaceholderText('Describe how it should work every time: the steps to follow, what to look at, and what to hand back.'), { target: { value: 'y' } })
    fireEvent.click(screen.getByTestId('sub-agents-save'))
    await waitFor(() => expect(screen.getByText('That name is taken by an official entry. Pick another.')).toBeTruthy())
    expect(saveMock).not.toHaveBeenCalled()
  })

  it('edit loads the entry, save carries its id and keeps its enabled state', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 4, user: [userEntry({ enabled: false })] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123-open'))
    expect(screen.getByTestId('sub-agents-form')).toBeTruthy()
    expect((screen.getByPlaceholderText('e.g. Contract checker') as HTMLInputElement).value).toBe('Contract checker')

    const updated = userEntry({ name: 'Contract checker v2' })
    saveMock.mockImplementation(async (request) => {
      expect(request.id).toBe('usr_abcdef0123')
      expect(request.enabled).toBe(false)
      expect(request.expectedRevision).toBe(4)
      return { ok: true, agent: updated, revision: 5 }
    })
    fireEvent.change(screen.getByPlaceholderText('e.g. Contract checker'), { target: { value: 'Contract checker v2' } })
    fireEvent.click(screen.getByTestId('sub-agents-save'))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123').textContent).toContain('Contract checker v2'))
  })

  it('delete from the edit page shows the undo bar; undo re-saves without the id', async () => {
    const entry = userEntry()
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 4, user: [entry] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123-open'))
    deleteMock.mockImplementation(async (request) => {
      expect(request).toEqual({ id: 'usr_abcdef0123', expectedRevision: 4 })
      return { revision: 5 }
    })
    fireEvent.click(screen.getByTestId('sub-agents-delete'))
    await waitFor(() => expect(screen.getByTestId('sub-agents-undo-bar')).toBeTruthy())
    expect(screen.queryByTestId('sub-agents-user-row-usr_abcdef0123')).toBeNull()

    saveMock.mockImplementation(async (request) => {
      expect(request.id).toBeUndefined()
      expect(request.name).toBe('Contract checker')
      expect(request.enabled).toBe(true)
      expect(request.expectedRevision).toBe(5)
      return { ok: true, agent: userEntry({ id: 'usr_newid000001' }), revision: 6 }
    })
    fireEvent.click(screen.getByTestId('sub-agents-undo'))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_newid000001')).toBeTruthy())
  })

  it('undo failure (retaken name) keeps the bar WITH the issue copy and the entry deleted; retry succeeds (审查 R1)', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 4, user: [userEntry()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123-open'))
    deleteMock.mockImplementation(async () => ({ revision: 5 }))
    fireEvent.click(screen.getByTestId('sub-agents-delete'))
    await waitFor(() => expect(screen.getByTestId('sub-agents-undo-bar')).toBeTruthy())
    expect(screen.queryByTestId('sub-agents-user-row-usr_abcdef0123')).toBeNull()

    // The undo re-save hits a duplicate (another entry took the name while
    // the bar was up): the bar MUST stay mounted showing the field copy and
    // the entry must stay deleted — pre-fix the hook cleared pendingUndo
    // before awaiting the save, so the bar unmounted and the failure was
    // fully silent.
    saveMock.mockImplementation(async () => ({
      ok: false,
      issues: [{ field: 'name', reason: 'duplicate_name' }],
      revision: 6,
    }))
    fireEvent.click(screen.getByTestId('sub-agents-undo'))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('sub-agents-undo-bar').textContent)
      .toContain('You already have a sub-agent with this name')
    expect(screen.queryByTestId('sub-agents-user-row-usr_abcdef0123')).toBeNull()
    expect(screen.queryByTestId('sub-agents-banner')).toBeNull()

    // Retry once the conflicting entry is gone → the success path clears the
    // bar and restores the entry.
    saveMock.mockImplementation(async () => ({
      ok: true,
      agent: userEntry({ id: 'usr_newid000001' }),
      revision: 7,
    }))
    fireEvent.click(screen.getByTestId('sub-agents-undo'))
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_newid000001')).toBeTruthy())
    expect(screen.queryByTestId('sub-agents-undo-bar')).toBeNull()
  })

  it('undo coded failure (revision conflict) surfaces the writeError banner and keeps the bar armed (审查 R1)', async () => {
    listMock.mockImplementation(async () => ({ ...emptyList(), revision: 4, user: [userEntry()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123-open'))
    deleteMock.mockImplementation(async () => ({ revision: 5 }))
    fireEvent.click(screen.getByTestId('sub-agents-delete'))
    await waitFor(() => expect(screen.getByTestId('sub-agents-undo-bar')).toBeTruthy())

    saveMock.mockImplementation(async () => {
      throw codedError('SUB_AGENTS_REVISION_CONFLICT')
    })
    // The refetch the conflict triggers shows the entry still deleted
    // (nothing restored it) — otherwise the row would legitimately come back
    // from the list itself, not from the undo.
    listMock.mockImplementation(async () => ({
      official: [],
      user: [],
      revision: 5,
      storeState: 'ok',
    }))
    fireEvent.click(screen.getByTestId('sub-agents-undo'))
    // The conflict also triggers the hook's refetch; wait for it so the
    // banner assertion sees settled state.
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('sub-agents-banner').textContent)
      .toContain('changed somewhere else')
    // The bar stays armed (retry-able), the entry stays deleted.
    expect(screen.getByTestId('sub-agents-undo-bar')).toBeTruthy()
    expect(screen.queryByTestId('sub-agents-user-row-usr_abcdef0123')).toBeNull()
  })

  it('after a save conflict the refreshed entry replaces view.editing and the retry sends the NEW state (审查 R5)', async () => {
    listMock.mockImplementation(async () => ({
      ...emptyList(),
      revision: 4,
      user: [userEntry({ enabled: false })],
    }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123-open'))
    expect(screen.getByTestId('sub-agents-form')).toBeTruthy()

    const saveRequests: SubAgentSaveRequest[] = []
    saveMock.mockImplementation(async (request) => {
      saveRequests.push({ ...request })
      if (saveRequests.length === 1) throw codedError('SUB_AGENTS_REVISION_CONFLICT')
      return { ok: true, agent: userEntry({ name: 'Contract checker v2' }), revision: 6 }
    })
    // The concurrent change the refetch reveals: the entry is now ENABLED.
    listMock.mockImplementation(async () => ({
      ...emptyList(),
      revision: 5,
      user: [userEntry({ enabled: true })],
    }))
    fireEvent.click(screen.getByTestId('sub-agents-save'))
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('sub-agents-form-error').textContent).toContain('changed somewhere else')
    // Let the refresh land and the fresh-entry effect replace view.editing.
    await act(async () => {})
    expect(screen.getByTestId('sub-agents-form')).toBeTruthy()

    fireEvent.click(screen.getByTestId('sub-agents-save'))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
    expect(saveRequests[0]).toMatchObject({ id: 'usr_abcdef0123', enabled: false, expectedRevision: 4 })
    // The retry carries the REFRESHED entry (enabled true) and the refreshed
    // revision — pre-fix it resent the stale enabled:false snapshot.
    expect(saveRequests[1]).toMatchObject({ id: 'usr_abcdef0123', enabled: true, expectedRevision: 5 })
    await waitFor(() => expect(
      screen.getByTestId('sub-agents-user-row-usr_abcdef0123').textContent,
    ).toContain('Contract checker v2'))
  })

  it('when the edited entry disappears in the conflict refetch, the form closes with the notFound banner (审查 R5)', async () => {
    listMock.mockImplementation(async () => ({
      ...emptyList(),
      revision: 4,
      user: [userEntry()],
    }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-user-row-usr_abcdef0123')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-user-row-usr_abcdef0123-open'))
    saveMock.mockImplementation(async () => {
      throw codedError('SUB_AGENTS_REVISION_CONFLICT')
    })
    listMock.mockImplementation(async () => ({
      ...emptyList(),
      revision: 5,
      user: [], // deleted elsewhere while the form was open
    }))
    fireEvent.click(screen.getByTestId('sub-agents-save'))
    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(screen.queryByTestId('sub-agents-form')).toBeNull()
    expect(screen.getByTestId('sub-agents-banner').textContent).toContain('no longer exists')
  })

  it('the description field shows a CODE-POINT counter (审查 R9)', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('sub-agents-create')).toBeTruthy())
    fireEvent.click(screen.getByTestId('sub-agents-create'))
    expect(screen.getByTestId('sub-agents-description-counter').textContent).toBe('0/120')
    // Two emoji are 2 code points but 4 UTF-16 units — the counter must not
    // use .length semantics (.maxLength would miscount and was not used).
    fireEvent.change(
      screen.getByPlaceholderText('e.g. Checks every contract against the same checklist and flags gaps and risks'),
      { target: { value: '😀😀' } },
    )
    expect(screen.getByTestId('sub-agents-description-counter').textContent).toBe('2/120')
  })
})
