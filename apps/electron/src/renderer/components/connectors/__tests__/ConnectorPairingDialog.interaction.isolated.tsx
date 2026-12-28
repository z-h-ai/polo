import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-578 U7 / 复审轮 — the pairing-code dialog through its REAL hosts (the
 * market view, the first-run setup window and the shared
 * useConnectorPairingPrompt state machine), isolated (mount recipe mirrors
 * ConnectCard.states.interaction.isolated.tsx):
 *
 * - AUTO-RAISE once per instance key (PAIR-08 any messaging package, PAIR-11
 *   also from the first-run window): a row OBSERVED crossing 非 connected →
 *   connected (messaging package, no owner) opens the dialog and fetches the
 *   one-time code. A freshly mounted hook that only ever sees an
 *   already-connected row (restart / remount) never auto-raises.
 * - DOUBLE-HOST: the connector tab AND the setup window run the hook
 *   simultaneously — the module-level shared state lets exactly one host
 *   open the dialog and exactly one paired toast fire.
 * - The dialog paints the six digits in three-digit groups; copy writes the
 *   clipboard and flips the label to「已复制」(reset when the code rotates);
 *   稍后再发 / × close; an unavailable (null) code states it plainly, keeps
 *   the way out, and retries on a bounded cadence instead of dead-ending.
 * - expiresAt drives the code refresh; every instances rewrite re-requests —
 *   the main-side peek keeps the LIVE code stable across those refetches.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// The connect modals read the committed workspace from the app shell —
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
const shouldShowFirstRunSetup = jest.fn(async (): Promise<boolean> => true)
const dismissFirstRunSetup = jest.fn(async (): Promise<void> => {})
const insightStart = jest.fn(async (): Promise<unknown> => ({}))

function pushChanged(): void {
  changedListener?.({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, instances: [...store] })
}

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { toast } = await import('sonner')
const { ConnectorMarketView } = await import('../ConnectorMarketView')
const { FirstRunSetupDialog } = await import('@/components/home/FirstRunSetupDialog')
const { __resetPairingPromptStateForTests, setPairingCodeRetryMsForTests, setPairingPromptNowForTests } = await import('@/hooks/useConnectorPairingPrompt')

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

function tree(children: ReactElement): ReactElement {
  return createElement(ProductSpaceProvider, {
    value: spaceValue() as never,
    children: createElement(I18nextProvider, { i18n }, children),
  }) as ReactElement
}

async function renderMarket(rows: ConnectionInstance[]): Promise<void> {
  store = rows
  render(tree(createElement(ConnectorMarketView)))
  await waitFor(() => {
    expect(screen.getByTestId('connector-market-view')).toBeTruthy()
    expect(connectorsGet).toHaveBeenCalled()
  })
}

/** Both real hosts in one tree — the double-dialog regression harness. */
async function renderBothHosts(rows: ConnectionInstance[]): Promise<void> {
  store = rows
  render(tree(createElement('div', null,
    createElement(ConnectorMarketView),
    createElement(FirstRunSetupDialog),
  )))
  await waitFor(() => {
    expect(screen.getByTestId('connector-market-view')).toBeTruthy()
    expect(connectorsGet).toHaveBeenCalled()
  })
  await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
}

/** Drive the observed 非 connected → connected transition through the push. */
function transitionToConnected(connectorId: string, extra: Partial<ConnectionInstance> = {}): void {
  act(() => {
    store = [row(connectorId, 'connecting')]
    pushChanged()
  })
  act(() => {
    store = [row(connectorId, 'connected', extra)]
    pushChanged()
  })
}

const OWNER = { ids: ['wxid-owner'], source: 'claim_code' as const, claimedAt: '2026-12-25T00:00:00.000Z' }

beforeEach(async () => {
  store = []
  changedListener = null
  connectorsGet.mockClear()
  connectorsConnect.mockClear()
  connectorsDisconnect.mockClear()
  connectorsClaimCode.mockReset()
  connectorsClaimCode.mockImplementation(async () => null)
  clipboardWriteText.mockReset()
  shouldShowFirstRunSetup.mockClear()
  dismissFirstRunSetup.mockClear()
  insightStart.mockClear()
  // The pairing state is MODULE-level (the double-host fix) — a fresh app
  // session per test, or one case's transition would pre-take another's key.
  __resetPairingPromptStateForTests()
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
      shouldShowFirstRunSetup: (...args: unknown[]) => shouldShowFirstRunSetup(...(args as [])),
      dismissFirstRunSetup: (...args: unknown[]) => dismissFirstRunSetup(...(args as [])),
      insightStart: (...args: unknown[]) => insightStart(...(args as [])),
      getSetupEntry: async () => ({}),
    },
  })
  await i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
  setPairingCodeRetryMsForTests(null)
  setPairingPromptNowForTests(null)
})

const PAIRED_EN = i18n.t('connector.pair.paired')
const DESC_EN = i18n.t('connector.pair.description', { name: i18n.t('connector.bundle.wecom.name') })
const CODE_TEXT_EN = i18n.t('connector.pair.copy')
const COPIED_EN = i18n.t('connector.pair.copied')

describe('POO-578 U7 配对码弹窗', () => {
  it('自动触发一次：connecting → connected（无 owner）→ 弹窗开、取码、三位分组大字；同键只弹一次，琥珀可再开', async () => {
    connectorsClaimCode.mockImplementation(async () => ({
      code: '246810',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    await renderMarket([])
    transitionToConnected('wecom')
    const dialog = await screen.findByTestId('connector-pairing-dialog')
    expect(dialog.textContent).toContain(i18n.t('connector.pair.title'))
    expect(dialog.textContent).toContain(DESC_EN)
    expect(dialog.textContent).not.toContain(i18n.t('connector.bundle.wecom.tagline'))
    // 六位数字按三位分组大字（写死的期望，不从实现推导）。
    expect(screen.getByTestId('connector-pairing-code').textContent).toBe('246 810')
    expect(connectorsClaimCode.mock.calls[0]).toEqual(['wecom'])

    // 关掉后再走一轮 连接→连上：同一实例键只自动弹一次（模块级集合）。
    fireEvent.click(screen.getByTestId('connector-pairing-later'))
    await waitFor(() => expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull())
    act(() => {
      store = []
      pushChanged()
    })
    transitionToConnected('wecom')
    await waitFor(() => expect(screen.getByTestId('connector-card-pair-wecom')).toBeTruthy())
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull()
    // 手动打开（卡片琥珀按钮）仍然可以再开。
    fireEvent.click(screen.getByTestId('connector-card-pair-wecom'))
    expect(await screen.findByTestId('connector-pairing-dialog')).toBeTruthy()
  })

  it('PAIR-08: 任意消息包无 owner 都弹——feishu 连上同样自动触发', async () => {
    connectorsClaimCode.mockImplementation(async () => ({
      code: '112233',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    await renderMarket([])
    transitionToConnected('feishu')
    await screen.findByTestId('connector-pairing-dialog')
    expect(connectorsClaimCode.mock.calls[0]).toEqual(['feishu'])
    expect(screen.getByTestId('connector-pairing-code').textContent).toBe('112 233')
  })

  it('PAIR-11: 首启小窗宿主同样自动弹（窗口开着时）', async () => {
    connectorsClaimCode.mockImplementation(async () => ({
      code: '445566',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    store = []
    render(tree(createElement(FirstRunSetupDialog)))
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    transitionToConnected('wecom')
    await screen.findByTestId('connector-pairing-dialog')
    expect(screen.getByTestId('connector-pairing-code').textContent).toBe('445 566')
  })

  it('双宿主（市场页签 + 首启窗）同一过渡只弹一个弹窗、paired toast 只一份', async () => {
    const toastSuccess = (): jest.Mock => toast.success as unknown as jest.Mock
    connectorsClaimCode.mockImplementation(async () => ({
      code: '778899',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    await renderBothHosts([])
    transitionToConnected('wecom')
    await screen.findByTestId('connector-pairing-dialog')
    // Radix 关闭态不渲染 content——恰好一个打开的弹窗。
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(screen.getAllByTestId('connector-pairing-dialog')).toHaveLength(1)
    // owner 出现 → 恰一份 paired toast，弹窗关闭。
    toastSuccess().mockClear()
    act(() => {
      store = [row('wecom', 'connected', { owner: OWNER })]
      pushChanged()
    })
    await waitFor(() => expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull())
    expect(toastSuccess()).toHaveBeenCalledTimes(1)
    expect(toastSuccess()).toHaveBeenCalledWith(PAIRED_EN)
  })

  it('复制写剪贴板 + 按钮短暂变「已复制」；稍后再发 / 右上 × 都能关窗', async () => {
    connectorsClaimCode.mockImplementation(async () => ({
      code: '135790',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    await renderMarket([])
    transitionToConnected('wecom')
    await screen.findByTestId('connector-pairing-dialog')
    fireEvent.click(screen.getByTestId('connector-pairing-copy'))
    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith('135790'))
    await waitFor(() => expect(screen.getByTestId('connector-pairing-copy').textContent).toContain(COPIED_EN))
    // 稍后再发 = onOpenChange(false) → 弹窗关。
    fireEvent.click(screen.getByTestId('connector-pairing-later'))
    await waitFor(() => expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull())

    // 再开 → 右上 ×（shell 的 DialogClose）同样关窗。
    fireEvent.click(screen.getByTestId('connector-card-pair-wecom'))
    await screen.findByTestId('connector-pairing-dialog')
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.close') }))
    await waitFor(() => expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull())
  })

  it('N4 等价：行重写推送（内容相同的行也重推）→ 弹窗换新码，且「已复制」随码复位', async () => {
    connectorsClaimCode.mockImplementation(async () => ({
      code: '111111',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    await renderMarket([])
    transitionToConnected('wecom')
    await waitFor(() => expect(screen.getByTestId('connector-pairing-code').textContent).toBe('111 111'))
    fireEvent.click(screen.getByTestId('connector-pairing-copy'))
    await waitFor(() => expect(screen.getByTestId('connector-pairing-copy').textContent).toContain(COPIED_EN))

    // 作废推送：同内容行、新数组 → 重取并渲染新码（主侧 peek 保证活码稳定，
    // 这里 mock 直接模拟「旧码已失效、新码已签」的应答），「已复制」随之复位。
    connectorsClaimCode.mockImplementation(async () => ({
      code: '999999',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    act(() => {
      store = [row('wecom', 'connected')]
      pushChanged()
    })
    await waitFor(() => expect(screen.getByTestId('connector-pairing-code').textContent).toBe('999 999'))
    await waitFor(() => expect(screen.getByTestId('connector-pairing-copy').textContent).toContain(CODE_TEXT_EN))
    expect(screen.getByTestId('connector-pairing-copy').textContent).not.toContain(COPIED_EN)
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
    transitionToConnected('wecom')
    // 到点 → 同弹窗内自动换新码（不关窗、不 fabricate；textContent 为分组形式）。
    await waitFor(() => expect(screen.getByTestId('connector-pairing-code').textContent).toContain('999 999'), { timeout: 3_000 })
    expect(connectorsClaimCode.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('code null → unavailable 句 + 保留「稍后再发」；接缝缩短后自动重取成功（有界重试非死端）', async () => {
    // 接缝必须在弹窗打开前设置——null 应答当时就按当前节奏排重取 timer。
    setPairingCodeRetryMsForTests(60)
    let serving = 0
    connectorsClaimCode.mockImplementation(async () => {
      serving += 1
      return serving === 1
        ? null
        : { code: '246810', expiresAt: new Date(Date.now() + 60_000).toISOString() }
    })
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
    // unavailable 态仍有出路：稍后再发按钮在。
    expect(screen.getByTestId('connector-pairing-later')).toBeTruthy()

    // null 不死端：重取（接缝已缩短）拿到码，弹窗自己恢复。
    await waitFor(() => expect(screen.getByTestId('connector-pairing-code').textContent).toBe('246 810'), { timeout: 3_000 })
    expect(screen.queryByTestId('connector-pairing-unavailable')).toBeNull()
    expect(connectorsClaimCode.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('重启（hook 重挂）不自动弹：首见已连未认主行保持安静', async () => {
    store = [row('wecom', 'connected')]
    render(tree(createElement(ConnectorMarketView)))
    await waitFor(() => expect(screen.getByTestId('connector-market-view')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('connector-card-pair-wecom')).toBeTruthy())
    // 给钩子一个空转周期：无过渡就不弹。
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull()
    expect(connectorsClaimCode).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// PAIR-01 微信修正（真机 e2e C11）: WeChat's row is written ONLY on the
// gateway's 'connected' event — there is no observable connecting phase, so
// the transition trigger never fires for a fresh WeChat connect. A FIRST-SEEN
// connected row whose connectedAt is fresh (< 60s) IS the completed connect
// and auto-raises; a stale or missing connectedAt (restart restore, PAIR-09)
// stays quiet behind the amber button. (Form ③ — the observable
// connecting→connected transition — stays pinned by the「自动触发一次」case
// above, which carries no connectedAt.)
// ---------------------------------------------------------------------------

describe('PAIR-01 首见「刚连上」判据（微信一次写入行）', () => {
  it('①首见 connected + connectedAt 在 60 秒内 → 视为刚连上，自动弹', async () => {
    const FIXED_T0 = Date.now()
    setPairingPromptNowForTests(() => FIXED_T0)
    connectorsClaimCode.mockImplementation(async () => ({
      code: '135790',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }))
    store = [row('wecom', 'connected', { connectedAt: new Date(FIXED_T0 - 5_000).toISOString() })]
    render(tree(createElement(ConnectorMarketView)))
    await waitFor(() => expect(screen.getByTestId('connector-market-view')).toBeTruthy())
    // 首见（无过渡可观察）也弹，取码随之而来。
    const dialog = await screen.findByTestId('connector-pairing-dialog')
    expect(dialog.textContent).toContain(DESC_EN)
    await waitFor(() => expect(screen.getByTestId('connector-pairing-code').textContent).toBe('135 790'))
    expect(connectorsClaimCode.mock.calls[0]).toEqual(['wecom'])
  })

  it('②首见 connected 但 connectedAt 超过 60 秒（重启恢复旧行）→ 不弹，琥珀兜底', async () => {
    const FIXED_T0 = Date.now()
    setPairingPromptNowForTests(() => FIXED_T0)
    store = [row('wecom', 'connected', { connectedAt: new Date(FIXED_T0 - 90_000).toISOString() })]
    render(tree(createElement(ConnectorMarketView)))
    await waitFor(() => expect(screen.getByTestId('connector-market-view')).toBeTruthy())
    await waitFor(() => expect(screen.getByTestId('connector-card-pair-wecom')).toBeTruthy())
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByTestId('connector-pairing-dialog')).toBeNull()
    expect(connectorsClaimCode).not.toHaveBeenCalled()
  })
})
