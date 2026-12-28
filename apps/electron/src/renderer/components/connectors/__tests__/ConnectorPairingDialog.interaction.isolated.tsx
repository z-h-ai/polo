import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-578 U7 — the pairing-code dialog through its REAL hosts (the market
 * view + the useConnectorPairingPrompt state machine), isolated (mount recipe
 * mirrors ConnectCard.states.interaction.isolated.tsx):
 *
 * - AUTO-RAISE once per instance key: a row OBSERVED crossing 非 connected →
 *   connected (messaging package, no owner) opens the dialog and fetches the
 *   one-time code. A freshly mounted hook that only ever sees an
 *   already-connected row (restart / remount) never auto-raises.
 * - The dialog paints the six digits in three-digit groups; copy writes the
 *   clipboard and flips the label to「已复制」;「稍后再发」closes; an
 *   unavailable (null) code states it plainly instead of fabricating digits.
 * - expiresAt drives the code refresh (the old claim-code seat's discipline,
 *   migrated); the owner appearing closes the dialog with the paired toast.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// The WeChat connect modal reads the committed workspace from the app shell —
// mock it like ConnectCard.states does.
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'ws-pair', workspaces: [{ id: 'ws-pair' }] }),
  useActiveWorkspace: () => ({ id: 'ws-pair' }),
}))

// Register only when no window exists yet (shared bun test process).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const ACCOUNT_ID = 'account-pair'
const SPACE_ID = 'space-pair'

let store: ConnectionInstance[] = []
type ChangedPush = { accountId: string; productSpaceId: string; instances: ConnectionInstance[] }
let changedListener: ((update: ChangedPush) => void) | null = null
const connectorsGet = jest.fn(async () => [...store])
const connectorsConnect = jest.fn(async () => null)
const connectorsDisconnect = jest.fn(async (connectorId: string) => {
  store = store.filter(row => row.connectorId !== connectorId)
  pushChanged()
})
const connectorsClaimCode = jest.fn(async (_connectorId: string): Promise<{ code: string; expiresAt: string } | null> => null)
const clipboardWriteText = jest.fn(async (_text: string): Promise<void> => {})

function pushChanged(): void {
  changedListener?.({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, instances: [...store] })
}

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { toast } = await import('sonner')
const { ConnectorMarketView } = await import('../ConnectorMarketView')

function row(connectorId: string, status: 'connecting' | 'connected', extra: Partial<ConnectionInstance> = {}): ConnectionInstance {
  return { connectorId: connectorId as ConnectionInstance['connectorId'], status, ...extra }
}

function spaceValue() {
  return {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: SPACE_ID,
    activeProductSpace: {
      id: SPACE_ID,
      kind: 'personal',
      name: 'U7 空间',
      accessMode: 'active',
      payer: { kind: 'account' },
    },
    productSpaces: [],
    allProductSpaces: [],
    personalProductSpaceId: SPACE_ID,
    productSpaceContextKey: createProductSpaceContextKey(ACCOUNT_ID, SPACE_ID),
    contextVersion: 1,
    pendingSwitch: null,
    onSelectProductSpace: () => {},
    onRequestSwitch: async () => {},
    onOpenCreateProject: () => {},
    onConfirmStopAndSwitch: () => {},
    onRetryFailedStops: () => {},
    onRetryTargetLoad: () => {},
    onCancelSwitch: () => {},
    onDismissTargetAccessLost: () => {},
    onStopSwitchExecution: () => {},
  }
}

function marketTree(): ReactElement {
  return createElement(ProductSpaceProvider, {
    value: spaceValue() as never,
    children: createElement(I18nextProvider, { i18n }, createElement(ConnectorMarketView)),
  }) as ReactElement
}

async function renderMarket(rows: ConnectionInstance[]): Promise<void> {
  store = rows
  render(marketTree())
  await waitFor(() => {
    expect(screen.getByTestId('connector-market-view')).toBeTruthy()
    expect(connectorsGet).toHaveBeenCalled()
  })
}

beforeEach(async () => {
  store = []
  changedListener = null
  connectorsGet.mockClear()
  connectorsConnect.mockClear()
  connectorsDisconnect.mockClear()
  connectorsClaimCode.mockReset()
  connectorsClaimCode.mockImplementation(async () => null)
  clipboardWriteText.mockReset()
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (...args: unknown[]) => clipboardWriteText(...(args as [string])) },
  })
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      connectorsGet: (...args: unknown[]) => connectorsGet(...(args as [])),
      connectorsConnect: (...args: unknown[]) => connectorsConnect(...(args as [])),
      connectorsDisconnect: (...args: unknown[]) => connectorsDisconnect(...(args as [string])),
      connectorsClaimCode: (...args: unknown[]) => connectorsClaimCode(...(args as [string])),
      onConnectorsChanged: (callback: typeof changedListener) => {
        changedListener = callback
        return () => { changedListener = null }
      },
    },
  })
  await i18n.changeLanguage('en')
})

afterEach(cleanup)

const PAIRED_EN = i18n.t('connector.pair.paired')
const DESC_EN = i18n.t('connector.pair.description', { name: i18n.t('connector.bundle.wecom.name') })

describe('POO-578 U7 配对码弹窗', () => {
  it('自动触发一次：connecting → connected（无 owner）→ 弹窗开、取码、三位分组大字', async () => {
    connectorsClaimCode.mockImplementation(async () => ({
      code: '246810',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    await renderMarket([])
    act(() => {
      store = [row('wecom', 'connecting')]
      pushChanged()
    })
    act(() => {
      store = [row('wecom', 'connected')]
      pushChanged()
    })
    const dialog = await screen.findByTestId('connector-pairing-dialog')
    expect(dialog.textContent).toContain(i18n.t('connector.pair.title'))
    expect(dialog.textContent).toContain(DESC_EN)
    expect(dialog.textContent).not.toContain(i18n.t('connector.bundle.wecom.tagline'))
    // 六位数字按三位分组大字（246810 → 「246 810」）。
    expect(screen.getByTestId('connector-pairing-code').textContent).toBe('246810'.replace(/(\d{3})(?=\d)/g, '$1 '))
    expect(connectorsClaimCode.mock.calls[0]).toEqual(['wecom'])

    // 关掉后再走一轮 连接→连上：同一实例键只自动弹一次。
    fireEvent.click(screen.getByTestId('connector-pairing-later'))
    await waitFor(() => expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull())
    act(() => {
      store = []
      pushChanged()
    })
    act(() => {
      store = [row('wecom', 'connecting')]
      pushChanged()
    })
    act(() => {
      store = [row('wecom', 'connected')]
      pushChanged()
    })
    await waitFor(() => expect(screen.getByTestId('connector-card-pair-wecom')).toBeTruthy())
    expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull()
    // 手动打开（卡片琥珀按钮）仍然可以再开。
    fireEvent.click(screen.getByTestId('connector-card-pair-wecom'))
    expect(await screen.findByTestId('connector-pairing-dialog')).toBeTruthy()
  })

  it('复制写剪贴板 + 按钮短暂变「已复制」；稍后再发关窗', async () => {
    connectorsClaimCode.mockImplementation(async () => ({
      code: '135790',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    await renderMarket([])
    act(() => {
      store = [row('wecom', 'connecting')]
      pushChanged()
    })
    act(() => {
      store = [row('wecom', 'connected')]
      pushChanged()
    })
    await screen.findByTestId('connector-pairing-dialog')
    fireEvent.click(screen.getByTestId('connector-pairing-copy'))
    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith('135790'))
    await waitFor(() => expect(screen.getByTestId('connector-pairing-copy').textContent).toContain(i18n.t('connector.pair.copied')))
    // 稍后再发 = onOpenChange(false) → 弹窗关。
    fireEvent.click(screen.getByTestId('connector-pairing-later'))
    await waitFor(() => expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull())
  })

  it('码过期自动换新（expiresAt 驱动重新拉取）', async () => {
    // 弹窗打开后不再有 instances 推送——期间唯一的取码触发就是 expiresAt
    // 到点的重取 timer。短效码只在开场 600ms 窗口内返回（每次 200ms 到期），
    // 之后同弹窗自动换成 999999。
    const startedAt = Date.now()
    connectorsClaimCode.mockImplementation(async () => {
      if (Date.now() - startedAt < 600) {
        return { code: '111111', expiresAt: new Date(Date.now() + 200).toISOString() }
      }
      return { code: '999999', expiresAt: new Date(Date.now() + 60_000).toISOString() }
    })
    await renderMarket([])
    act(() => {
      store = [row('wecom', 'connecting')]
      pushChanged()
    })
    act(() => {
      store = [row('wecom', 'connected')]
      pushChanged()
    })
    // 到点 → 同弹窗内自动换新码（不关窗、不 fabricate；textContent 为分组形式）。
    await waitFor(() => expect(screen.getByTestId('connector-pairing-code').textContent).toContain('999 999'), { timeout: 3_000 })
    expect(connectorsClaimCode.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('owner 出现 → 自动关窗 + paired toast；行消失（断开）静默关窗', async () => {
    const toastSuccess = (): jest.Mock => toast.success as unknown as jest.Mock
    connectorsClaimCode.mockImplementation(async () => ({
      code: '246810',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    await renderMarket([])
    act(() => {
      store = [row('wecom', 'connecting')]
      pushChanged()
    })
    act(() => {
      store = [row('wecom', 'connected')]
      pushChanged()
    })
    await screen.findByTestId('connector-pairing-dialog')
    toastSuccess().mockClear()
    act(() => {
      store = [row('wecom', 'connected', {
        owner: { ids: ['wxid-owner'], source: 'claim_code', claimedAt: '2026-12-25T00:00:00.000Z' },
      })]
      pushChanged()
    })
    await waitFor(() => expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull())
    expect(toastSuccess()).toHaveBeenCalledWith(PAIRED_EN)

    // 断开中途关窗：行消失 → 静默关（无 toast）。
    act(() => {
      store = []
      pushChanged()
    })
    act(() => {
      store = [row('wecom', 'connecting')]
      pushChanged()
    })
    act(() => {
      store = [row('wecom', 'connected')]
      pushChanged()
    })
    await waitFor(() => expect(screen.getByTestId('connector-card-pair-wecom')).toBeTruthy())
    // 第二轮被集合挡住 → 手动打开再断开。
    fireEvent.click(screen.getByTestId('connector-card-pair-wecom'))
    await screen.findByTestId('connector-pairing-dialog')
    toastSuccess().mockClear()
    act(() => {
      store = []
      pushChanged()
    })
    await waitFor(() => expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull())
    expect(toastSuccess()).not.toHaveBeenCalled()
  })

  it('code null → unavailable 句（不 fabricate 数字）', async () => {
    await renderMarket([])
    // 首见即已连（无过渡）→ 不自动弹；手动打开命中 null 取码。
    act(() => {
      store = [row('wecom', 'connected')]
      pushChanged()
    })
    await waitFor(() => expect(screen.getByTestId('connector-card-pair-wecom')).toBeTruthy())
    expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull()
    fireEvent.click(screen.getByTestId('connector-card-pair-wecom'))
    await screen.findByTestId('connector-pairing-dialog')
    expect(screen.getByTestId('connector-pairing-unavailable').textContent).toContain(i18n.t('connector.pair.unavailable'))
    expect(screen.queryByTestId('connector-pairing-code')).toBeNull()
  })

  it('重启（hook 重挂）不自动弹：首见已连未认主行保持安静', async () => {
    store = [row('wecom', 'connected')]
    render(marketTree())
    await waitFor(() => expect(screen.getByTestId('connector-market-view')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('connector-card-pair-wecom')).toBeTruthy())
    // 给钩子一个空转周期：无过渡就不弹。
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull()
    expect(connectorsClaimCode).not.toHaveBeenCalled()
  })
})
