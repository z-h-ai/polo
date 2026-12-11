import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, useEffect, useReducer, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

// Runs in its OWN bun process (isolated suite).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// ── electronAPI seam ─────────────────────────────────────────────────────────
const adminListEntries = mock(async (): Promise<unknown> => ({ success: true as const }))
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { adminListEntries },
})

// ── Harness ──────────────────────────────────────────────────────────────────
const rendered: Array<{ usable: boolean; enterpriseVisible: unknown; canCreate: unknown; accountId: string | null }> = []
let useAdminEntriesHook!: (accountId: string | null) => {
  entries: import('@polo-ai/shared/admin/types').AdminEntries | null
  usable: boolean
  refreshIfStale: () => void
  refreshNow: () => void
}
/** The account binding under test: `setHarnessAccount` re-renders the harness
 * with a new value, simulating the login/switch/logout identity change (阻塞4)
 * the way the real hook's own setState drives App's re-render. */
let harnessAccountId: string | null = 'account-a'
const FIXTURE_ACCOUNT_EVENT = 'fixture:admin-entries-account-changed'
function setHarnessAccount(id: string | null) {
  harnessAccountId = id
  window.dispatchEvent(new Event(FIXTURE_ACCOUNT_EVENT))
}
function Harness(): ReactNode {
  const [, bump] = useReducer((count: number) => count + 1, 0)
  useEffect(() => {
    const onChange = () => bump()
    window.addEventListener(FIXTURE_ACCOUNT_EVENT, onChange)
    return () => window.removeEventListener(FIXTURE_ACCOUNT_EVENT, onChange)
  }, [])
  const value = useAdminEntriesHook(harnessAccountId)
  rendered.push({
    usable: value.usable,
    enterpriseVisible: value.entries?.creator.visible,
    canCreate: value.entries?.enterprise.canCreate,
    accountId: harnessAccountId,
  })
  return createElement('div', {
    'data-testid': 'probe',
    onClick: () => value.refreshIfStale(),
    onDoubleClick: () => value.refreshNow(),
  })
}

const { render, cleanup, screen, fireEvent } = await import('@testing-library/react')
const { useAdminEntries } = await import('../useAdminEntries') as typeof import('../useAdminEntries')
useAdminEntriesHook = useAdminEntries

function renderHarness() {
  return render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
}

const okEntries = {
  success: true as const,
  enterprise: { visible: true, entry: '/enterprise/org-a/members', canCreate: false },
  creator: { visible: true, qualification: 'active', entry: '/creator-center' },
  consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'creator'] },
}
const accountBOkEntries = {
  ...okEntries,
  enterprise: { visible: false, entry: '/enterprise/org-b/members', canCreate: true },
  creator: { visible: false, qualification: 'none', entry: '/creator-workbench/login' },
}

/** The throttle clock is Date.now(); tests freeze it and advance manually. */
let now = 1_700_000_000_000
const realNow = Date.now
Date.now = () => now

beforeEach(() => {
  now = 1_700_000_000_000
  harnessAccountId = 'account-a'
  adminListEntries.mockImplementation(async () => okEntries)
})

afterEach(() => {
  cleanup()
  adminListEntries.mockClear()
})

describe('useAdminEntries (POO-326 U7)', () => {
  it('reads once per throttle window and normalizes the payload', async () => {
    renderHarness()
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    // A second trigger inside the 60s window is skipped entirely.
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    expect(rendered.at(-1)).toEqual({ usable: true, enterpriseVisible: true, canCreate: false, accountId: 'account-a' })
  })

  it('reads again once the 60s window since the last SUCCESS has passed', async () => {
    renderHarness()
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    now += 60_001
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(2)
  })

  it('refreshNow bypasses the window (creation success, qualification refusal)', async () => {
    renderHarness()
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    fireEvent.dblClick(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(2)
  })

  it('is single-flight: a burst of triggers reads once', async () => {
    let release!: () => void
    adminListEntries.mockImplementation(() => new Promise(resolve => {
      release = () => resolve(okEntries)
    }))
    renderHarness()
    fireEvent.click(screen.getByTestId('probe'))
    fireEvent.click(screen.getByTestId('probe'))
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)?.usable).toBe(true)
  })

  it('keeps the cache on a failed read; drops to unusable only when the cache is empty', async () => {
    renderHarness()
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    adminListEntries.mockImplementation(async () => ({ success: false as const, errorCode: 'SERVER_ERROR', message: 'x' }))
    now += 60_001
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    // The cached gates stay (no flapping between triggers); usable stays true.
    expect(rendered.at(-1)).toEqual({ usable: true, enterpriseVisible: true, canCreate: false, accountId: 'account-a' })
    // A fresh mount (new hook instance) with the failure has no cache: gates
    // fail closed (usable false) — the caller hides creator/create entries.
    cleanup()
    rendered.length = 0
    renderHarness()
    await new Promise(resolve => setTimeout(resolve, 0))
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)?.usable).toBe(false)
  })

  it('treats a thrown read like a failed one (fail silent)', async () => {
    adminListEntries.mockImplementation(async () => { throw new Error('rpc down') })
    renderHarness()
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)?.usable).toBe(false)
  })

  // ── POO-326 review 阻塞4: the cache/clock/single-flight bind to the account ──

  it('forces ONE read on login identity change (the login-ready read is the hook\'s own)', async () => {
    renderHarness()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    expect(rendered.at(-1)).toEqual({ usable: true, enterpriseVisible: true, canCreate: false, accountId: 'account-a' })
  })

  it('an account switch inside the 60s window drops the cache and the clock and re-reads', async () => {
    renderHarness()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)?.enterpriseVisible).toBe(true)
    // Account B signs in 1s later — the throttle clock and account A's gates die.
    adminListEntries.mockImplementation(async () => accountBOkEntries)
    now += 1_000
    setHarnessAccount('account-b')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(2)
    expect(rendered.at(-1)).toEqual({ usable: true, enterpriseVisible: false, canCreate: true, accountId: 'account-b' })
    // The new account's OWN clock rules from now on: a trigger right after is
    // throttled (the switch did not leave the clock at zero forever).
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(2)
    now += 60_001
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(3)
  })

  it('a failed read for the NEW account never rides the old account\'s cache', async () => {
    renderHarness()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)?.usable).toBe(true)
    adminListEntries.mockImplementation(async () => ({ success: false as const, errorCode: 'SERVER_ERROR', message: 'x' }))
    setHarnessAccount('account-b')
    await new Promise(resolve => setTimeout(resolve, 0))
    // Gates fail CLOSED on the empty cache (previous account's payload gone).
    expect(rendered.at(-1)).toEqual({ usable: false, enterpriseVisible: undefined, canCreate: undefined, accountId: 'account-b' })
  })

  it('a mid-flight read of the OUTGOING account never repopulates the cache', async () => {
    let release!: () => void
    adminListEntries.mockImplementation(() => new Promise(resolve => {
      release = () => resolve(okEntries)
    }))
    renderHarness()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    // Account B signs in while account A's read is still in flight.
    adminListEntries.mockImplementation(async () => accountBOkEntries)
    setHarnessAccount('account-b')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(2)
    // Account A's straggler answer lands — it must be discarded whole.
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)).toEqual({ usable: true, enterpriseVisible: false, canCreate: true, accountId: 'account-b' })
  })

  it('logout (null account) drops the gates and reads nothing', async () => {
    renderHarness()
    await new Promise(resolve => setTimeout(resolve, 0))
    setHarnessAccount(null)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)).toEqual({ usable: false, enterpriseVisible: undefined, canCreate: undefined, accountId: null })
    // No read is issued for a signed-out account.
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
  })

  it('an in-flight read at LOGOUT lands into dead gates and never flips usable (r2 review 建议7)', async () => {
    let release!: () => void
    adminListEntries.mockImplementation(() => new Promise(resolve => {
      release = () => resolve(okEntries)
    }))
    renderHarness()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    // The identity disappears while the login-ready read is still in flight.
    setHarnessAccount(null)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)).toEqual({ usable: false, enterpriseVisible: undefined, canCreate: undefined, accountId: null })
    // The straggler answer lands — the account-generation guard discards it
    // whole and the gates stay dead (usable never flips true).
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rendered.at(-1)).toEqual({ usable: false, enterpriseVisible: undefined, canCreate: undefined, accountId: null })
    expect(adminListEntries).toHaveBeenCalledTimes(1)
  })

  it('refreshNow after logout mints zero RPC (r2 review 建议7)', async () => {
    renderHarness()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    setHarnessAccount(null)
    await new Promise(resolve => setTimeout(resolve, 0))
    // Both triggers on a signed-out account — unthrottled (refreshNow) and
    // throttled (refreshIfStale) — read nothing (阻塞4: the hook refuses to
    // mint an RPC without an identity, whatever the caller's urgency).
    fireEvent.dblClick(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    fireEvent.click(screen.getByTestId('probe'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(adminListEntries).toHaveBeenCalledTimes(1)
    expect(rendered.at(-1)?.usable).toBe(false)
  })
})
