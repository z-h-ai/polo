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
import { getDefaultStore } from 'jotai'
import type { CapabilityConfirmRequest, PairRequestedEvent } from '@polo-ai/shared/protocol'
import { extAccessPendingConfirmsAtom, extAccessPendingPairsAtom } from '@/atoms/external-access'

// AC-C3-5 (high-risk overlay: title + parameter summary, allow/deny answer
// exactly once), AC-C3-10 (two windows — one approves, the other self-closes
// on the resolved push), AC-C3-12's renderer-visible half (the card renders
// in EVERY window that receives the push; the zero-visible-window summon is
// the main-process presenter, C1), and the countdown/expired faces.

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// ── Radix Dialog: pass-through stub (happy-dom has no portal pipeline) ──────
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogContent: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) => createElement('div', { 'data-testid': testId }, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))

// ── window.electronAPI seam: respond mocks + capturable push listeners ──────
const pairRespondMock = mock(async (_pairId: string, _allow: boolean): Promise<{ ok: true }> => ({ ok: true }))
const confirmRespondMock = mock(async (_requestId: string, _allow: boolean): Promise<{ ok: true; accepted: boolean }> => ({ ok: true, accepted: true }))

type Listener = (event: unknown) => void
const listenerRegistry = new Map<string, Set<Listener>>()
function firePush(name: string, event: unknown): void {
  for (const cb of listenerRegistry.get(name) ?? []) cb(event)
}
function listenerMock(name: string) {
  return (cb: Listener) => {
    if (!listenerRegistry.has(name)) listenerRegistry.set(name, new Set())
    listenerRegistry.get(name)!.add(cb)
    return () => { listenerRegistry.get(name)!.delete(cb) }
  }
}

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    extAccessPairRespond: pairRespondMock,
    extAccessConfirmRespond: confirmRespondMock,
    onExtAccessPairRequested: listenerMock('pairRequested'),
    onExtAccessPairResolved: listenerMock('pairResolved'),
    onExtAccessConfirmRequested: listenerMock('confirmRequested'),
    onExtAccessConfirmResolved: listenerMock('confirmResolved'),
  },
})

const { cleanup, render, screen, fireEvent, waitFor, act } = await import('@testing-library/react')
const { ExternalAccessOverlays } = await import('../ExternalAccessOverlays')

function renderHost() {
  return render(createElement(I18nextProvider, { i18n }, createElement(ExternalAccessOverlays)))
}

function resetQueueStore(): void {
  const store = getDefaultStore()
  store.set(extAccessPendingPairsAtom, [])
  store.set(extAccessPendingConfirmsAtom, [])
}

const SOON = Date.now() + 120 * 1000

function pairEvent(overrides: Partial<PairRequestedEvent> = {}): PairRequestedEvent {
  return {
    pairId: 'pair-overlay-0001',
    name: 'contract-checker',
    pid: 4242,
    cliVersion: '0.131.0',
    workspaceId: 'ws-01',
    requestedAt: new Date(SOON - 60_000).toISOString(),
    expiresAt: new Date(SOON).toISOString(),
    ...overrides,
  }
}

function confirmRequest(overrides: Partial<CapabilityConfirmRequest> = {}): CapabilityConfirmRequest {
  return {
    requestId: 'confirm-0001',
    capabilityId: 'connector.feishu.connect',
    titleKey: 'capability.connector.feishu.connect.title',
    summary: 'connect feishu workspace "acme"',
    source: 'cli-direct',
    pairId: 'pair-overlay-0001',
    pairName: 'contract-checker',
    workspaceId: 'ws-01',
    createdAt: new Date(SOON - 60_000).toISOString(),
    expiresAt: new Date(SOON).toISOString(),
    ...overrides,
  }
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  listenerRegistry.clear()
  pairRespondMock.mockImplementation(async () => ({ ok: true }))
  confirmRespondMock.mockImplementation(async () => ({ ok: true, accepted: true }))
  pairRespondMock.mockClear()
  confirmRespondMock.mockClear()
  resetQueueStore()
})

afterEach(() => {
  cleanup()
  resetQueueStore()
  try {
    jest.useRealTimers()
  } catch {
    // already real
  }
})

describe('ExternalAccessOverlays — AC-C3-5 high-risk confirmation', () => {
  it('renders the capability title, parameter summary and source; allow answers ONCE and closes', async () => {
    renderHost()
    await act(async () => { firePush('confirmRequested', confirmRequest()) })

    expect(screen.getByTestId('ext-access-confirm-overlay')).toBeTruthy()
    // Capability title resolves through the manifest titleKey (C0's key family).
    expect(screen.getByTestId('ext-access-confirm-title').textContent).toBe('Connect Feishu')
    // Parameter summary verbatim (≤200 chars, never raw args).
    expect(screen.getByTestId('ext-access-confirm-summary').textContent).toBe('connect feishu workspace "acme"')
    // Source line (来源).
    expect(screen.getByTestId('ext-access-confirm-source').textContent).toBe('CLI (direct)')
    // Countdown face present.
    expect(screen.getByTestId('ext-access-confirm-countdown')).toBeTruthy()

    fireEvent.click(screen.getByTestId('ext-access-confirm-allow'))
    await waitFor(() => expect(confirmRespondMock).toHaveBeenCalledTimes(1))
    expect(confirmRespondMock.mock.calls[0]).toEqual(['confirm-0001', true])
    // The card closes for the actor right away.
    await waitFor(() => expect(screen.queryByTestId('ext-access-confirm-overlay')).toBeNull())

    // Not repeatable: no second respond even when another push races in.
    await act(async () => { firePush('confirmRequested', confirmRequest()) })
    await act(async () => { firePush('confirmResolved', { requestId: 'confirm-0001', outcome: 'approved' }) })
    expect(confirmRespondMock).toHaveBeenCalledTimes(1)
  })

  it('deny answers once with allow=false; the resolved push closes the OTHER window card', async () => {
    // Two hosts = the AC-C3-10 two-window posture (the same push feeds both).
    renderHost()
    renderHost()
    await act(async () => { firePush('confirmRequested', confirmRequest({ requestId: 'confirm-0002' })) })
    expect(screen.getAllByTestId('ext-access-confirm-overlay')).toHaveLength(2)

    fireEvent.click(screen.getAllByTestId('ext-access-confirm-deny')[0]!)
    await waitFor(() => expect(confirmRespondMock).toHaveBeenCalledTimes(1))
    expect(confirmRespondMock.mock.calls[0]).toEqual(['confirm-0002', false])
    // Both cards gone: the actor's optimistic drop + the sibling window's
    // resolved-push drop.
    await act(async () => { firePush('confirmResolved', { requestId: 'confirm-0002', outcome: 'denied' }) })
    expect(screen.queryByTestId('ext-access-confirm-overlay')).toBeNull()
    expect(confirmRespondMock).toHaveBeenCalledTimes(1)
  })

  it('chat-sourced requests label the 来源 line as Conversation', async () => {
    renderHost()
    await act(async () => { firePush('confirmRequested', confirmRequest({ requestId: 'confirm-0003', source: 'chat' as const })) })
    expect(screen.getByTestId('ext-access-confirm-source').textContent).toBe('Conversation')
    await act(async () => { firePush('confirmResolved', { requestId: 'confirm-0003', outcome: 'denied' }) })
  })

  // POO-673 C6 (summaryKey 渲染贯通): a payload carrying the structured key
  // renders the CURRENT locale's leaf copy (not the server-rendered zh
  // fallback); the fallback path is covered by the first test above.
  it('renders the structured summaryKey per locale when the payload carries it', async () => {
    renderHost()
    await act(async () => {
      firePush('confirmRequested', confirmRequest({
        requestId: 'confirm-0004',
        summaryKey: 'capability.connector.feishu.connect.summary.default',
        summaryParams: { name: 'acme' },
      }))
    })
    expect(screen.getByTestId('ext-access-confirm-summary').textContent)
      .toBe(i18n.t('capability.connector.feishu.connect.summary.default', { name: 'acme' }))
    // English, not the server fallback string riding `summary`.
    expect(screen.getByTestId('ext-access-confirm-summary').textContent).not.toBe('connect feishu workspace "acme"')
    await act(async () => { firePush('confirmResolved', { requestId: 'confirm-0004', outcome: 'approved' }) })
  })
})

describe('ExternalAccessOverlays — AC-C3-10 pairing request across windows', () => {
  it('both windows render the card; one approval closes both with exactly one respond', async () => {
    renderHost()
    renderHost()
    await act(async () => { firePush('pairRequested', pairEvent()) })
    expect(screen.getAllByTestId('ext-access-pair-overlay')).toHaveLength(2)
    expect(screen.getAllByTestId('ext-access-pair-name')[0]!.textContent).toBe('contract-checker')

    fireEvent.click(screen.getAllByTestId('ext-access-pair-approve')[0]!)
    await waitFor(() => expect(pairRespondMock).toHaveBeenCalledTimes(1))
    expect(pairRespondMock.mock.calls[0]).toEqual(['pair-overlay-0001', true])

    // The server settles once and pushes resolved to ALL windows — the second
    // window's card self-closes WITHOUT a second respond (首个回应生效).
    await act(async () => { firePush('pairResolved', { pairId: 'pair-overlay-0001', status: 'approved', workspaceId: 'ws-01' }) })
    expect(screen.queryByTestId('ext-access-pair-overlay')).toBeNull()
    expect(pairRespondMock).toHaveBeenCalledTimes(1)
  })

  it('a failed respond releases the once-guard so the mounted card can answer again', async () => {
    renderHost()
    await act(async () => { firePush('pairRequested', pairEvent({ pairId: 'pair-overlay-0002' })) })
    pairRespondMock.mockImplementation(async () => { throw new Error('polo-rpc-code:CLIENT_DISCONNECTED:stub') })
    fireEvent.click(screen.getByTestId('ext-access-pair-approve'))
    await waitFor(() => expect(pairRespondMock).toHaveBeenCalledTimes(1))
    // The card stayed up (no optimistic drop on failure).
    expect(screen.getByTestId('ext-access-pair-overlay')).toBeTruthy()
    pairRespondMock.mockImplementation(async () => ({ ok: true }))
    fireEvent.click(screen.getByTestId('ext-access-pair-approve'))
    await waitFor(() => expect(pairRespondMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByTestId('ext-access-pair-overlay')).toBeNull())
  })

  it('an expired card shows the expired face and closes locally without writing', async () => {
    renderHost()
    await act(async () => {
      firePush('pairRequested', pairEvent({ pairId: 'pair-overlay-0003', expiresAt: new Date(Date.now() - 1000).toISOString() }))
    })
    expect(screen.getByTestId('ext-access-pair-overlay')).toBeTruthy()
    expect(screen.getByTestId('ext-access-pair-dismiss')).toBeTruthy()
    expect(screen.queryByTestId('ext-access-pair-approve')).toBeNull()
    fireEvent.click(screen.getByTestId('ext-access-pair-dismiss'))
    expect(screen.queryByTestId('ext-access-pair-overlay')).toBeNull()
    expect(pairRespondMock).toHaveBeenCalledTimes(0)
  })

  it('duplicate pushes for the same id do not stack cards', async () => {
    renderHost()
    await act(async () => {
      firePush('pairRequested', pairEvent({ pairId: 'pair-overlay-0004' }))
      firePush('pairRequested', pairEvent({ pairId: 'pair-overlay-0004' }))
    })
    expect(screen.getAllByTestId('ext-access-pair-overlay')).toHaveLength(1)
    await act(async () => { firePush('pairResolved', { pairId: 'pair-overlay-0004', status: 'denied' }) })
  })
})
