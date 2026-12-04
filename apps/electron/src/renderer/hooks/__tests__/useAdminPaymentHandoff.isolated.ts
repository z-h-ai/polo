import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

// Runs in its OWN bun process (isolated suite).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// ── Mutable fixtures ─────────────────────────────────────────────────────────
// One mock.module per seam, each reading a module-level fixture at CALL time,
// so every test flips the environment without re-importing anything.

/** POO-259 PAY-TAB-12: the WebUI branch is driven through this flag. bun's
 * mock.module SNAPSHOTS the factory result (getters never re-evaluate), so
 * flipping the branch RE-REGISTERS the mock — re-calling mock.module updates
 * both new and existing importers. The mock exposes the full export surface
 * of lib/platform so unrelated modules in the hook's graph keep running. */
let webUIActive = false
function setWebUI(active: boolean) {
  webUIActive = active
  mock.module('@/lib/platform', () => ({
    isWebUI: active,
    isMac: false,
    isWindows: false,
    isLinux: false,
    PATH_SEP: '/',
    getFileManagerName: () => 'Finder',
    getPathBasename: (path: string) => path.split('/').pop() || path,
  }))
}
setWebUI(false)

interface SpaceFixture {
  accountId: string
  activeProductSpaceId: string
  contextVersion: number
  pendingSwitch: string | null
  activeProductSpace: { kind: 'personal' | 'enterprise'; role?: string } | null
}

let spaceFixture: SpaceFixture | null = null
mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => spaceFixture,
}))

interface ShellFixture {
  openPaymentCenter?: (scope: { accountId: string; productSpaceId: string; workspaceId: string }) => void
  activeWorkspaceId?: string | null
}

let shellFixture: ShellFixture | null = null
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => shellFixture,
}))

// ── electronAPI seam (browser handoff flow) ──────────────────────────────────
const handoffUrl = 'https://admin.example.com/pay/handoff#ticket=' + 'B'.repeat(43)
const adminPaymentHandoff = mock(async () => ({
  success: true as const,
  accountId: 'account-a',
  productSpaceId: 'space-personal',
  url: handoffUrl,
}))
const openUrl = mock(async (_url: string) => {})

const openPaymentCenter = mock((_scope: { accountId: string; productSpaceId: string; workspaceId: string }) => {})

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: { adminPaymentHandoff, openUrl },
})

const personalScope: SpaceFixture = {
  accountId: 'account-a',
  activeProductSpaceId: 'space-personal',
  contextVersion: 1,
  pendingSwitch: null,
  activeProductSpace: { kind: 'personal' },
}

// ── Harness ──────────────────────────────────────────────────────────────────
const rendered: Array<{ canOpenPayment: boolean }> = []
let useAdminPaymentHandoffHook!: () => { canOpenPayment: boolean; openPayment: () => Promise<void> }
function Harness(): ReactNode {
  const value = useAdminPaymentHandoffHook()
  rendered.push({ canOpenPayment: value.canOpenPayment })
  return createElement('button', {
    type: 'button',
    'data-testid': 'open-payment',
    onClick: () => { void value.openPayment() },
  })
}

const { render, cleanup, waitFor, fireEvent, screen } = await import('@testing-library/react')
const { useAdminPaymentHandoff } =
  await import('../useAdminPaymentHandoff') as typeof import('../useAdminPaymentHandoff')
useAdminPaymentHandoffHook = useAdminPaymentHandoff

function renderHarness() {
  return render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
}

beforeEach(() => {
  setWebUI(false)
  spaceFixture = personalScope
  shellFixture = { openPaymentCenter, activeWorkspaceId: 'ws-main' }
  adminPaymentHandoff.mockClear()
  openUrl.mockClear()
  openPaymentCenter.mockClear()
  rendered.length = 0
})

afterEach(() => {
  cleanup()
  setWebUI(false)
})

describe('useAdminPaymentHandoff — Electron tab flow (POO-259 PAY-TAB-01)', () => {
  it('opens the payment-center tab with the FULL scope and never mints a handoff ticket', async () => {
    renderHarness()
    expect(rendered.at(-1)!.canOpenPayment).toBe(true)

    fireEvent.click(screen.getByTestId('open-payment'))
    await waitFor(() => expect(openPaymentCenter).toHaveBeenCalledTimes(1))
    expect(openPaymentCenter).toHaveBeenCalledWith({
      accountId: 'account-a',
      productSpaceId: 'space-personal',
      workspaceId: 'ws-main',
    })
    // The tab flow REPLACES the browser handoff entirely.
    expect(adminPaymentHandoff).not.toHaveBeenCalled()
    expect(openUrl).not.toHaveBeenCalled()
  })
})

describe('useAdminPaymentHandoff — legacy browser flow kept (POO-259 PAY-TAB-12)', () => {
  beforeEach(() => { setWebUI(true) })

  it('WebUI keeps the browser handoff even when the shell offers the tab', async () => {
    renderHarness()

    fireEvent.click(screen.getByTestId('open-payment'))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(handoffUrl))
    expect(adminPaymentHandoff).toHaveBeenCalledTimes(1)
    expect(openPaymentCenter).not.toHaveBeenCalled()
  })

  it('an Electron shell without openPaymentCenter keeps the browser flow', async () => {
    shellFixture = { activeWorkspaceId: 'ws-main' }
    renderHarness()

    fireEvent.click(screen.getByTestId('open-payment'))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(handoffUrl))
    expect(adminPaymentHandoff).toHaveBeenCalledTimes(1)
    expect(openPaymentCenter).not.toHaveBeenCalled()
  })

  it('a shell tab flow with an INCOMPLETE scope (no workspace id) falls back to the browser flow', async () => {
    shellFixture = { openPaymentCenter, activeWorkspaceId: null }
    renderHarness()

    fireEvent.click(screen.getByTestId('open-payment'))
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(handoffUrl))
    // The partition derivation needs all three scope ids — never open the
    // tab with a guessed workspace.
    expect(openPaymentCenter).not.toHaveBeenCalled()
    expect(adminPaymentHandoff).toHaveBeenCalledTimes(1)
  })

  it('in-flight guard: a second click during a minting handoff is dropped silently', async () => {
    // Browser flow (no tab path) so the in-flight window spans an await.
    shellFixture = { activeWorkspaceId: 'ws-main' }
    let releaseHandoff!: (value: Awaited<ReturnType<typeof adminPaymentHandoff>>) => void
    adminPaymentHandoff.mockImplementationOnce(() => new Promise(resolve => { releaseHandoff = resolve }))
    renderHarness()

    fireEvent.click(screen.getByTestId('open-payment'))
    await waitFor(() => expect(releaseHandoff).toBeDefined())
    fireEvent.click(screen.getByTestId('open-payment'))
    releaseHandoff({ success: true, accountId: 'account-a', productSpaceId: 'space-personal', url: handoffUrl })
    await waitFor(() => expect(openUrl).toHaveBeenCalledTimes(1))
    // One handoff at a time: the second click never minted a competing ticket.
    expect(adminPaymentHandoff).toHaveBeenCalledTimes(1)
    expect(openUrl).toHaveBeenCalledWith(handoffUrl)
  })
})

describe('useAdminPaymentHandoff — canOpenPayment role gate unchanged (journey #1)', () => {
  it('personal space opens; enterprise member, pending switch and absent space do not', () => {
    spaceFixture = personalScope
    renderHarness()
    expect(rendered.at(-1)!.canOpenPayment).toBe(true)
    cleanup()

    spaceFixture = { ...personalScope, activeProductSpaceId: 'space-ent', activeProductSpace: { kind: 'enterprise', role: 'member' } }
    renderHarness()
    expect(rendered.at(-1)!.canOpenPayment).toBe(false)
    cleanup()

    spaceFixture = { ...personalScope, pendingSwitch: 'switching' }
    renderHarness()
    expect(rendered.at(-1)!.canOpenPayment).toBe(false)
    cleanup()

    spaceFixture = null
    renderHarness()
    expect(rendered.at(-1)!.canOpenPayment).toBe(false)
  })
})
