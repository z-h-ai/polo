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

// ============================================================
// C7-D2 压力：FIFO 队列在 20 连发 + 乱序 resolved/超时混合下不得卡队。
// 真机验收 D2（16:01-16:12）的持续形态 = 过期队头占位（服务端已
// confirm_timeout 结算），resolved 推送缺位时整队 headBlocked，后续确认
// 全部不渲染，推送恢复才冲出。队头必须有自主出队路径（看门狗）。
// ============================================================

describe('ExternalAccessOverlays — C7-D2 压力（20 连发 + 乱序 resolved）', () => {
  function pressureRequest(index: number, overrides: Partial<CapabilityConfirmRequest> = {}): CapabilityConfirmRequest {
    return confirmRequest({
      requestId: `confirm-press-${String(index).padStart(2, '0')}`,
      summary: `pressure-summary-${String(index).padStart(2, '0')}`,
      ...overrides,
    })
  }

  it('20 个 confirm 连发 + 乱序 resolved：恒一卡、恒队头、resolved 各归各、队列可正常推进', async () => {
    renderHost()
    const requests = Array.from({ length: 20 }, (_, i) => pressureRequest(i))
    await act(async () => {
      for (const request of requests) firePush('confirmRequested', request)
    })

    // 恒一卡且恒队头：无论乱序 resolved 命中谁，渲染的始终是 pendingConfirms[0]。
    const visibleHeadIs = async (index: number) => {
      await waitFor(() => {
        expect(screen.queryByTestId('ext-access-confirm-overlay')).toBeTruthy()
        expect(screen.getByTestId('ext-access-confirm-summary').textContent).toBe(requests[index]!.summary)
      })
    }
    await visibleHeadIs(0)

    // 乱序 resolved：跳过队头，只摘各自的 id（多窗口/迟到推送的乱序形态）。
    await act(async () => {
      for (const index of [7, 3, 19, 12, 5]) {
        firePush('confirmResolved', { requestId: requests[index]!.requestId, outcome: 'timeout' })
      }
    })
    // 队头未动，仍是第 0 张；其余未 resolved 的照旧排队（不渲染第二张）。
    expect(screen.getByTestId('ext-access-confirm-summary').textContent).toBe(requests[0]!.summary)
    expect(screen.getAllByTestId('ext-access-confirm-overlay')).toHaveLength(1)

    // 队头逐一 resolved → 队列按序推进；乱序批次已摘掉的（3,5,7…）被跳过。
    const headsInOrder = [0, 1, 2, 4, 6, 8]
    for (let i = 0; i < headsInOrder.length - 1; i++) {
      await act(async () => {
        firePush('confirmResolved', { requestId: requests[headsInOrder[i]!]!.requestId, outcome: 'denied' })
      })
      await visibleHeadIs(headsInOrder[i + 1]!)
    }
  })

  it('队头 resolved 丢失且已过期 → 无点击自动出队，下一张浮现（看门狗防 headBlocked）', async () => {
    const warnSpy: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnSpy.push(args.map(arg => typeof arg === 'object' ? JSON.stringify(arg) : String(arg)).join(' '))
      originalWarn(...args)
    }

    try {
      renderHost()
      // 队头：已过期且超出看门狗宽限（服务端 confirm_timeout 结算的迟到形态）。
      const stalledHead = pressureRequest(0, { expiresAt: new Date(Date.now() - 60_000).toISOString() })
      const second = pressureRequest(1)
      await act(async () => {
        firePush('confirmRequested', stalledHead)
        firePush('confirmRequested', second)
      })

      // 起初渲染过期队头（expired face）。
      expect(screen.getByTestId('ext-access-confirm-summary').textContent).toBe(stalledHead.summary)
      expect(screen.getByTestId('ext-access-confirm-dismiss')).toBeTruthy()

      // 无点击、无 resolved 推送 → 看门狗本地出队，第二张自动浮现。
      await waitFor(() => {
        expect(screen.getByTestId('ext-access-confirm-summary').textContent).toBe(second.summary)
      }, { timeout: 5_000 })
      // 出队是本地行为：respond 零调用（服务端按自己的时限结算）。
      expect(confirmRespondMock).toHaveBeenCalledTimes(0)
      // 可观测：卡头停滞被记录（id + 过期时刻），排查有抓手。
      expect(warnSpy.some(line => line.includes('confirm-press-00'))).toBe(true)
    } finally {
      console.warn = originalWarn
    }
  })
})
