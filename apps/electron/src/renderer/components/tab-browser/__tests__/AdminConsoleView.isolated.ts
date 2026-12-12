import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { TabInstance } from '../../../../shared/tab-browser-types'

// Runs in its OWN bun process (isolated suite).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
await i18n.changeLanguage('zh-Hans')

// ── Seams ────────────────────────────────────────────────────────────────────
const toastCalls: Array<{ kind: string; message: string }> = []
mock.module('sonner', () => ({
  toast: {
    success: (message: string) => { toastCalls.push({ kind: 'success', message }) },
    error: (message: string) => { toastCalls.push({ kind: 'error', message }) },
    info: (message: string) => { toastCalls.push({ kind: 'info', message }) },
    dismiss: () => {},
  },
}))

const shellFixture: {
  onAdminConsoleLeft?: () => void
  refreshAdminEntries?: (options?: { force?: boolean }) => void
  onEnterpriseCreated?: (enterpriseId: string) => void
} = {}
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => shellFixture,
}))

const spaceFixture: {
  accountId: string
  activeProductSpaceId: string
  contextVersion: number
  pendingSwitch: null | Record<string, string>
  activeProductSpace: { kind: string; enterpriseId?: string } | null
  productSpaces: Array<{ id: string }>
} = {
  accountId: 'account-a',
  activeProductSpaceId: 'owned',
  contextVersion: 1,
  pendingSwitch: null,
  activeProductSpace: { kind: 'enterprise', enterpriseId: 'org-a' },
  productSpaces: [{ id: 'personal' }],
}
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => spaceFixture,
}))
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => ({ isDark: false }) }))

const tabShellFixture = {
  closeTab: mock((_tabId: string) => {}),
  updateTabInfo: mock((_update: { id: string } & Record<string, unknown>) => {}),
  registerWebAppNavigation: mock((_id: string, _c: unknown) => {}),
}
const ADMIN_PARTITION = 'persist:admin-console-enterprise-aaaa'
mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({
    paymentCenterPartition: null,
    adminConsolePartitionScope: {
      accountId: 'account-a',
      enterprise: ADMIN_PARTITION,
      creator: 'persist:admin-console-creator-bbbb',
    },
    closeTab: tabShellFixture.closeTab,
    updateTabInfo: tabShellFixture.updateTabInfo,
    registerWebAppNavigation: tabShellFixture.registerWebAppNavigation,
  }),
}))

// ── electronAPI seam ─────────────────────────────────────────────────────────
const HANDOFF_URL = 'https://admin.example.com/console/handoff#ticket=' + 'A'.repeat(43)
const adminListEntries = mock(async () => ({
  success: true as const,
  enterprise: { visible: true, entry: '/enterprise/org-a/members', canCreate: false },
  creator: { visible: false, entry: '/creator-workbench/login' },
  consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'creator'] },
}))
const adminConsoleHandoff = mock(async (): Promise<unknown> => ({ success: true as const }))
const adminGetStatus = mock(async () => ({
  loggedIn: true, adminUrl: 'https://admin.example.com', userId: 'account-a', username: null, displayName: null,
}))
const openUrl = mock(async (_url: string) => {})
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { adminListEntries, adminConsoleHandoff, adminGetStatus, openUrl },
})

// ── Fixtures ─────────────────────────────────────────────────────────────────
function adminTab(kind: 'enterprise-console' | 'creator-center' | 'create-enterprise'): TabInstance {
  const id = kind === 'enterprise-console' ? 'admin-console-enterprise'
    : kind === 'creator-center' ? 'admin-console-creator' : 'admin-console-create-enterprise'
  return {
    id, appId: id, type: 'webapp', title: '测试', isLoading: false,
    adminConsole: { accountId: 'account-a', kind },
  }
}

// ── Harness ──────────────────────────────────────────────────────────────────
const { render, cleanup, screen, act, waitFor } = await import('@testing-library/react')
const { EmbeddedAdminTabView } =
  await import('../EmbeddedAdminTabView') as typeof import('../EmbeddedAdminTabView')
const {
  __resetAdminConsoleClickOriginsForTests,
  __resetAdminConsoleRejectionMemoryForTests,
} = await import('../../../lib/admin-console-session') as typeof import('../../../lib/admin-console-session')

function renderView(tab: TabInstance) {
  return render(createElement(I18nextProvider, { i18n }, createElement(EmbeddedAdminTabView, { tab, active: true })))
}

/** The mounted guest element with an injectable probe answer. */
function guest(): HTMLElement | null {
  return document.querySelector('webview')
}

function stubProbe(answers: Array<Record<string, unknown>>) {
  const element = guest()
  if (!element) throw new Error('no guest mounted')
  let call = 0
  Object.defineProperty(element, 'executeJavaScript', {
    configurable: true,
    value: async () => {
      const answer = answers[Math.min(call, answers.length - 1)]
      call += 1
      return answer
    },
  })
  return element
}

async function settleProbes() {
  // The probe schedule samples at 0/300/1000ms after did-stop-loading.
  await new Promise(resolve => setTimeout(resolve, 1250))
}

beforeEach(() => {
  __resetAdminConsoleClickOriginsForTests()
  __resetAdminConsoleRejectionMemoryForTests()
  spaceFixture.pendingSwitch = null
  adminListEntries.mockClear()
  adminConsoleHandoff.mockClear()
  adminGetStatus.mockClear()
  adminListEntries.mockImplementation(async () => ({
    success: true as const,
    enterprise: { visible: true, entry: '/enterprise/org-a/members', canCreate: false },
    creator: { visible: false, entry: '/creator-workbench/login' },
    consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'creator'] },
  }))
  adminConsoleHandoff.mockImplementation(async () => ({ success: true as const, url: HANDOFF_URL, accountId: 'account-a', target: 'enterprise' }))
  toastCalls.length = 0
  tabShellFixture.closeTab.mockClear()
  openUrl.mockClear()
  shellFixture.onAdminConsoleLeft = undefined
  shellFixture.refreshAdminEntries = undefined
  shellFixture.onEnterpriseCreated = undefined
})

afterEach(cleanup)

describe('EmbeddedAdminTabView enterprise-console kind (POO-326 U7)', () => {
  it('mounts the guest through a console handoff ticket on the account partition', async () => {
    renderView(adminTab('enterprise-console'))
    await waitFor(() => {
      const element = guest()
      expect(element).toBeTruthy()
      expect(element!.getAttribute('src')).toBe(HANDOFF_URL)
    })
    expect(adminConsoleHandoff).toHaveBeenCalledWith({ target: 'enterprise', landing: '/console/handoff' })
    expect(guest()!.getAttribute('partition')).toBe(ADMIN_PARTITION)
    // POO-326 裁决2: the admin webview carries `allowpopups` so the popup
    // requests reach Main's setWindowOpenHandler (rule 12).
    expect(guest()!.hasAttribute('allowpopups')).toBe(true)
    expect(openUrl).not.toHaveBeenCalled()
  })

  it('a remembered refusal survives a closed tab: the reopened tab mounts the ticket-free page directly (裁决1)', async () => {
    adminConsoleHandoff.mockImplementation(async () => ({
      success: false as const, errorCode: 'phone_verification_required', message: 'no phone',
    }))
    const first = renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(guest()?.getAttribute('src')).toBe('https://admin.example.com/enterprise/login'))
    expect(adminConsoleHandoff).toHaveBeenCalledTimes(1)
    // The tab is CLOSED — the view unmounts with it. The app-level memory keeps
    // the refusal (a per-view ref would forget it here).
    first.unmount()
    adminConsoleHandoff.mockClear()
    renderView(adminTab('enterprise-console'))
    // Reopening does NOT re-issue: the memory answers before any ticket mint,
    // and the ticket-free login page mounts straight away.
    await waitFor(() => expect(guest()?.getAttribute('src')).toBe('https://admin.example.com/enterprise/login'))
    expect(adminConsoleHandoff).not.toHaveBeenCalled()
  })

  it('routes a phone refusal to the ticket-free login page without an error and remembers it', async () => {
    adminConsoleHandoff.mockImplementation(async () => ({
      success: false as const, errorCode: 'phone_verification_required', message: 'no phone',
    }))
    renderView(adminTab('enterprise-console'))
    await waitFor(() => {
      const element = guest()
      expect(element).toBeTruthy()
      expect(element!.getAttribute('src')).toBe('https://admin.example.com/enterprise/login')
    })
    expect(toastCalls).toEqual([])
    // The guest is mounted WITHOUT the overlay covering the login page.
    expect(screen.queryByTestId('admin-console-overlay')).toBeNull()
    // A manual reload re-runs entry resolution: the memory is cleared with it.
    adminConsoleHandoff.mockImplementation(async () => ({ success: true as const, url: HANDOFF_URL, accountId: 'account-a', target: 'enterprise' }))
    act(() => { tabShellFixture.registerWebAppNavigation.mock.calls.length })
    // Trigger the reload control through the registered navigation controls.
    const controls = tabShellFixture.registerWebAppNavigation.mock.calls.at(-1)?.[1] as { reloadOrStop: () => void } | null
    expect(controls).toBeTruthy()
    await act(async () => { controls!.reloadOrStop() })
    await waitFor(() => expect(adminConsoleHandoff).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(adminConsoleHandoff).toHaveBeenCalledTimes(2)
  })

  it('a click-originated refusal of every other code closes the tab and falls back to the browser', async () => {
    const { markAdminConsoleClickOrigin } = await import('../../../lib/admin-console-session')
    markAdminConsoleClickOrigin('account-a', 'enterprise-console')
    adminConsoleHandoff.mockImplementation(async () => ({
      success: false as const, errorCode: 'source_session_invalid', message: 'source gone',
    }))
    renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(tabShellFixture.closeTab).toHaveBeenCalledWith('admin-console-enterprise'))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://admin.example.com/enterprise/org-a/members'))
  })

  it('a restart-restored tab keeps its error placeholder and retry on the same refusal', async () => {
    adminConsoleHandoff.mockImplementation(async () => ({
      success: false as const, errorCode: 'NOT_FOUND', message: 'not upgraded',
    }))
    renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(screen.getByTestId('admin-console-retry')).toBeTruthy())
    expect(tabShellFixture.closeTab).not.toHaveBeenCalled()
    expect(openUrl).not.toHaveBeenCalled()
  })

  it('renews once through a fresh ticket when the probe answers expired', async () => {
    renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(guest()).toBeTruthy())
    await act(async () => {
      stubProbe([{ expired: true, path: '/enterprise/org-a/members', hash: '', search: '' }])
      guest()!.dispatchEvent(new Event('did-stop-loading'))
      guest()!.dispatchEvent(new Event('did-attach'))
    })
    await settleProbes()
    await waitFor(() => expect(adminConsoleHandoff).toHaveBeenCalledTimes(2))
  })

  it('does not renew while the phone rejection is remembered; the login page stays usable', async () => {
    adminConsoleHandoff.mockImplementation(async () => ({
      success: false as const, errorCode: 'phone_verification_required', message: 'no phone',
    }))
    renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(guest()?.getAttribute('src')).toBe('https://admin.example.com/enterprise/login'))
    await act(async () => {
      stubProbe([
        { expired: true, path: '/enterprise/login', hash: '', search: '' },
      ])
      guest()!.dispatchEvent(new Event('did-stop-loading'))
      guest()!.dispatchEvent(new Event('did-attach'))
    })
    await settleProbes()
    // No second ticket attempt, no error toast — the user keeps typing.
    expect(adminConsoleHandoff).toHaveBeenCalledTimes(1)
    expect(toastCalls).toEqual([])
    expect(screen.queryByTestId('admin-console-overlay')).toBeNull()
  })

  it('leaving the login path clears the remembered rejection and refills the budget', async () => {
    adminConsoleHandoff.mockImplementation(async () => ({
      success: false as const, errorCode: 'phone_verification_required', message: 'no phone',
    }))
    renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(guest()?.getAttribute('src')).toBe('https://admin.example.com/enterprise/login'))
    // The user finished phone verification in-tab: the guest moved to the real page.
    await act(async () => {
      stubProbe([{ expired: false, path: '/enterprise/org-a/members', hash: '', search: '' }])
      guest()!.dispatchEvent(new Event('did-stop-loading'))
      guest()!.dispatchEvent(new Event('did-attach'))
    })
    await settleProbes()
    // A later expiry renews again (memory cleared by leaving the login path).
    await act(async () => {
      stubProbe([{ expired: true, path: '/enterprise/org-a/members', hash: '', search: '' }])
      guest()!.dispatchEvent(new Event('did-stop-loading'))
    })
    await settleProbes()
    await waitFor(() => expect(adminConsoleHandoff).toHaveBeenCalledTimes(2))
  })

  it('a signed-out probe removes the overlay and never mints a ticket', async () => {
    renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(guest()).toBeTruthy())
    const minted = adminConsoleHandoff.mock.calls.length
    await act(async () => {
      stubProbe([{ expired: false, path: '/enterprise/login', hash: '', search: '?signedOut=1' }])
      guest()!.dispatchEvent(new Event('did-stop-loading'))
      guest()!.dispatchEvent(new Event('did-attach'))
    })
    await settleProbes()
    expect(adminConsoleHandoff).toHaveBeenCalledTimes(minted)
    expect(screen.queryByTestId('admin-console-overlay')).toBeNull()
  })

  it('a thrown probe lifts the segment cover instead of leaving it stuck (r2 review 必修)', async () => {
    renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(guest()).toBeTruthy())
    // The activation segment re-armed the cover; a probe that THROWS
    // (navigation in flight / guest torn down — the reviewer's reproduced
    // case) must take it off again: unknown never renews, but the overlay
    // must never be the only thing the user can see.
    const minted = adminConsoleHandoff.mock.calls.length
    await act(async () => {
      const element = guest()!
      Object.defineProperty(element, 'executeJavaScript', {
        configurable: true,
        value: async () => {
          throw new Error('navigation in flight')
        },
      })
      element.dispatchEvent(new Event('did-stop-loading'))
      element.dispatchEvent(new Event('did-attach'))
    })
    await settleProbes()
    expect(screen.queryByTestId('admin-console-overlay')).toBeNull()
    // Unknown never counts as expired: no renewal was minted for it.
    expect(adminConsoleHandoff).toHaveBeenCalledTimes(minted)
    expect(toastCalls).toEqual([])
  })

  it('leaving the tab reports onAdminConsoleLeft (rule 08 trigger)', async () => {
    const onAdminConsoleLeft = mock(() => {})
    shellFixture.onAdminConsoleLeft = onAdminConsoleLeft
    const view = renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(guest()).toBeTruthy())
    view.rerender(createElement(I18nextProvider, { i18n }, createElement(EmbeddedAdminTabView, { tab: adminTab('enterprise-console'), active: false })))
    expect(onAdminConsoleLeft).toHaveBeenCalledTimes(1)
  })

  it('a pending switch neither closes the tab nor blocks the renewal (裁决2: the ticket fence is account-only)', async () => {
    // r1 建议2 locked the fence to the ACCOUNT; this locks the resident-tab
    // half of it: a switch going pending mid-segment must not close the
    // resident tab and must not strand the renewal (only a real account
    // change may).
    const view = renderView(adminTab('enterprise-console'))
    await waitFor(() => expect(guest()).toBeTruthy())
    expect(adminConsoleHandoff).toHaveBeenCalledTimes(1)
    spaceFixture.pendingSwitch = { targetSpaceId: 'owned' }
    view.rerender(createElement(I18nextProvider, { i18n }, createElement(EmbeddedAdminTabView, { tab: adminTab('enterprise-console'), active: true })))
    await act(async () => {
      stubProbe([{ expired: true, path: '/enterprise/org-a/members', hash: '', search: '' }])
      guest()!.dispatchEvent(new Event('did-stop-loading'))
      guest()!.dispatchEvent(new Event('did-attach'))
    })
    await settleProbes()
    await waitFor(() => expect(adminConsoleHandoff).toHaveBeenCalledTimes(2))
    expect(tabShellFixture.closeTab).not.toHaveBeenCalled()
    expect(toastCalls).toEqual([])
  })
})

describe('EmbeddedAdminTabView create-enterprise kind (rule 07)', () => {
  it('reports the fresh enterprise id once the create page jumps to /enterprise/<id>/…', async () => {
    const onEnterpriseCreated = mock((_id: string) => {})
    shellFixture.onEnterpriseCreated = onEnterpriseCreated
    renderView(adminTab('create-enterprise'))
    await waitFor(() => expect(guest()).toBeTruthy())
    await act(async () => {
      const element = guest()!
      stubProbe([{ expired: false, path: '/enterprise/create', hash: '', search: '' }])
      element.dispatchEvent(new Event('did-attach'))
      // The guest arrives on the create page first — the tracker only arms
      // on a real create-page visit — then jumps (in-page, pushState-style)
      // to the fresh enterprise.
      element.dispatchEvent(Object.assign(new Event('did-navigate-in-page'), { url: 'https://admin.example.com/enterprise/create' }))
      element.dispatchEvent(Object.assign(new Event('did-navigate-in-page'), { url: 'https://admin.example.com/enterprise/org-new/overview' }))
    })
    await settleProbes()
    expect(onEnterpriseCreated).toHaveBeenCalledWith('org-new')
  })

  it('a jump to a static route never reports a creation', async () => {
    const onEnterpriseCreated = mock((_id: string) => {})
    shellFixture.onEnterpriseCreated = onEnterpriseCreated
    renderView(adminTab('create-enterprise'))
    await waitFor(() => expect(guest()).toBeTruthy())
    await act(async () => {
      const element = guest()!
      stubProbe([{ expired: false, path: '/enterprise/create', hash: '', search: '' }])
      element.dispatchEvent(new Event('did-attach'))
      element.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://admin.example.com/enterprise/access' }))
    })
    await settleProbes()
    expect(onEnterpriseCreated).not.toHaveBeenCalled()
  })

  it('routes a creator qualification refusal to tab close + forced entries re-read', async () => {
    const refreshAdminEntries = mock((_options?: { force?: boolean }) => {})
    shellFixture.refreshAdminEntries = refreshAdminEntries
    adminConsoleHandoff.mockImplementation(async () => ({
      success: false as const, errorCode: 'creator_qualification_required', message: 'no qualification',
    }))
    renderView(adminTab('creator-center'))
    await waitFor(() => expect(tabShellFixture.closeTab).toHaveBeenCalledWith('admin-console-creator'))
    await waitFor(() => expect(refreshAdminEntries).toHaveBeenCalledWith({ force: true }))
    expect(openUrl).not.toHaveBeenCalled()
  })
})

describe('EmbeddedAdminTabView create-enterprise panel signal (第二信号, 预发实测适配)', () => {
  /** Script-aware probe stub: the session probe and the panel probe share the
   * executeJavaScript channel; answers are keyed by the script's own marker. */
  function stubProbesByScript(scripts: { session: Array<Record<string, unknown>>; panel: Array<Record<string, unknown>> }) {
    const element = guest()
    if (!element) throw new Error('no guest mounted')
    let session = 0
    let panel = 0
    let panelCalls = 0
    Object.defineProperty(element, 'executeJavaScript', {
      configurable: true,
      value: async (code: string) => {
        if (code.includes('enterprise-create-success')) {
          panelCalls += 1
          const answer = scripts.panel[Math.min(panel, scripts.panel.length - 1)]
          panel += 1
          return answer
        }
        const answer = scripts.session[Math.min(session, scripts.session.length - 1)]
        session += 1
        return answer
      },
    })
    return { panelCalls: () => panelCalls }
  }

  it('the poll samples the success panel and fires the receipt id through the SAME chain', async () => {
    const onEnterpriseCreated = mock((_id: string) => {})
    shellFixture.onEnterpriseCreated = onEnterpriseCreated
    renderView(adminTab('create-enterprise'))
    await waitFor(() => expect(guest()).toBeTruthy())
    await act(async () => {
      const element = guest()!
      // The panel appears only on the SECOND poll tick (a slow in-page POST —
      // the real-device timing the shipped 1s probe burst cannot cover).
      const calls = stubProbesByScript({
        session: [{ expired: false, path: '/enterprise/create', hash: '', search: '' }],
        panel: [
          { onCreatePage: true, panelPresent: false, enterpriseId: null },
          { onCreatePage: true, panelPresent: true, enterpriseId: 'org-panel' },
        ],
      })
      element.dispatchEvent(new Event('did-attach'))
      element.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://admin.example.com/enterprise/create' }))
      element.dispatchEvent(new Event('did-stop-loading'))
      // One probe burst samples at ~1s; the poll then ticks every 1.5s.
      await new Promise(resolve => setTimeout(resolve, 3600))
      expect(calls.panelCalls()).toBeGreaterThanOrEqual(2)
    })
    expect(onEnterpriseCreated).toHaveBeenCalledTimes(1)
    expect(onEnterpriseCreated).toHaveBeenCalledWith('org-panel')
    // One creation per guest: later ticks must not re-fire.
    await new Promise(resolve => setTimeout(resolve, 1800))
    expect(onEnterpriseCreated).toHaveBeenCalledTimes(1)
  }, 20_000)

  it('the panel probe never runs before the create page was reached (非创建页不误触发)', async () => {
    const onEnterpriseCreated = mock((_id: string) => {})
    shellFixture.onEnterpriseCreated = onEnterpriseCreated
    renderView(adminTab('create-enterprise'))
    await waitFor(() => expect(guest()).toBeTruthy())
    await act(async () => {
      const element = guest()!
      // The session probe answers "on the create page" (which arms the poll)
      // but NO navigation event ever reached the tracker: hasSeenCreatePage()
      // is false, so the tick must not even execute the panel script.
      const calls = stubProbesByScript({
        session: [{ expired: false, path: '/enterprise/create', hash: '', search: '' }],
        panel: [{ onCreatePage: true, panelPresent: true, enterpriseId: 'org-hostile' }],
      })
      element.dispatchEvent(new Event('did-attach'))
      element.dispatchEvent(new Event('did-stop-loading'))
      await new Promise(resolve => setTimeout(resolve, 3600))
      expect(calls.panelCalls()).toBe(0)
    })
    expect(onEnterpriseCreated).not.toHaveBeenCalled()
  }, 20_000)

  it('a panel detection off the create page never fires and the poll stands down', async () => {
    const onEnterpriseCreated = mock((_id: string) => {})
    shellFixture.onEnterpriseCreated = onEnterpriseCreated
    renderView(adminTab('create-enterprise'))
    await waitFor(() => expect(guest()).toBeTruthy())
    await act(async () => {
      const element = guest()!
      // The guest reaches the create page (tracker armed), then the probes
      // answer "somewhere else": the poll stops without firing, and the
      // navigation signal handles the segment instead.
      const calls = stubProbesByScript({
        session: [{ expired: false, path: '/enterprise/create', hash: '', search: '' }],
        panel: [{ onCreatePage: false, panelPresent: false, enterpriseId: null }],
      })
      element.dispatchEvent(new Event('did-attach'))
      element.dispatchEvent(Object.assign(new Event('did-navigate'), { url: 'https://admin.example.com/enterprise/create' }))
      element.dispatchEvent(new Event('did-stop-loading'))
      await new Promise(resolve => setTimeout(resolve, 3600))
      expect(calls.panelCalls()).toBeGreaterThanOrEqual(1)
    })
    expect(onEnterpriseCreated).not.toHaveBeenCalled()
  }, 20_000)
})
