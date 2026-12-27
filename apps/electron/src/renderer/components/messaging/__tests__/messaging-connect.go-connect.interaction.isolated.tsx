import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-512 U3 (PAGE-06) — the「去连接」toast flow from the session menu:
 *
 * - Feishu / WeChat NOT connected → one info toast ({{name}} 还没连接…) with
 *   a「去连接」ACTION; clicking it opens the connector tab focused on that
 *   platform's card (the market view scrolls it into view and focuses it).
 *   The Settings page is never navigated for these two platforms.
 * - Telegram keeps its pre-existing branch (navigate to messaging settings +
 *   toast) untouched.
 *
 * Mount recipe mirrors HomePage.c11-layout.interaction.isolated.ts; the menu
 * primitives are stubbed with plain buttons so the HOOK logic under test
 * (useMessagingConnect) runs without a Radix menu root.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// The market's WechatConnectModal reads the committed workspace from the app
// shell (a real provider is app-level) — mock it like the U2 suite does.
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'ws-u3', workspaces: [{ id: 'ws-u3' }] }),
  useActiveWorkspace: () => ({ id: 'ws-u3' }),
}))

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

// Plain-button menu primitives: the unit under test is the connect HOOK and
// the item labels, not the Radix dropdown plumbing.
mock.module('@/components/ui/menu-context', () => ({
  useMenuComponents: () => ({
    MenuItem: ({ children, onClick }: { children?: unknown; onClick?: () => void }) =>
      createElement('button', { type: 'button', onClick, 'data-testid': 'menu-item' }, children as never),
    Separator: () => createElement('div'),
    Sub: ({ children }: { children?: unknown }) => createElement('div', null, children as never),
    SubTrigger: ({ children }: { children?: unknown }) =>
      createElement('button', { type: 'button', 'data-testid': 'menu-sub-trigger' }, children as never),
    SubContent: ({ children }: { children?: unknown }) => createElement('div', null, children as never),
  }),
}))

const navigateMock = jest.fn((_path: string) => {})
mock.module('@/lib/navigate', () => ({
  navigate: (...args: unknown[]) => navigateMock(...(args as [string])),
  routes: { view: { settings: (subpage: string) => `settings/${subpage}` } },
}))

const toastInfoMock = mock((_message: string, _options?: unknown) => {})
const toastErrorMock = mock((_message: string) => {})
const toastSuccessMock = mock((_message: string) => {})
mock.module('sonner', () => ({
  toast: { info: toastInfoMock, error: toastErrorMock, success: toastSuccessMock },
}))

const ACCOUNT_ID = 'account-u3'
const SPACE_ID = 'space-u3'

let store: ConnectionInstance[] = []
let changedListener: ((update: { accountId: string; productSpaceId: string; instances: ConnectionInstance[] }) => void) | null = null
const connectorsGet = jest.fn(async () => [...store])
const connectorsDisconnect = jest.fn(async () => {})
const connectorsClaimCode = jest.fn(async (_connectorId: string): Promise<{ code: string; expiresAt: string } | null> => null)

const getMessagingConfig = jest.fn(async () => ({
  runtime: {
    telegram: { platform: 'telegram', connected: false },
    whatsapp: { platform: 'whatsapp', connected: false },
    lark: { platform: 'lark', connected: false },
    wechat: { platform: 'wechat', connected: false },
  },
}))

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { ConnectorMarketView } = await import('@/components/connectors/ConnectorMarketView')
const { MessagingSessionMenuItem } = await import('../MessagingSessionMenuItem')

function spaceValue() {
  return {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: SPACE_ID,
    activeProductSpace: {
      id: SPACE_ID,
      kind: 'personal',
      name: 'U3 空间',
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

function tree(): ReactElement {
  return createElement(ProductSpaceProvider, {
    value: spaceValue() as never,
    children: createElement(I18nextProvider, { i18n }, createElement(
      'div',
      null,
      createElement(ConnectorMarketView),
      createElement(MessagingSessionMenuItem, { sessionId: 'session-u3' }),
    )),
  }) as ReactElement
}

/** The latest toast payload (message + action), for assertions and clicks. */
function lastToast(): { message: string; actionLabel: string | null; fire: () => void } | null {
  const call = toastInfoMock.mock.calls.at(-1) as unknown as
    | [string, { action?: { label: string; onClick: () => void } }]
    | undefined
  if (!call) return null
  const [message, options] = call
  const action = options?.action
  return {
    message,
    actionLabel: action?.label ?? null,
    fire: () => action?.onClick(),
  }
}

beforeEach(async () => {
  store = []
  changedListener = null
  toastInfoMock.mockReset()
  toastInfoMock.mockImplementation(() => {})
  toastErrorMock.mockReset()
  toastSuccessMock.mockReset()
  navigateMock.mockClear()
  connectorsGet.mockClear()
  connectorsDisconnect.mockClear()
  connectorsClaimCode.mockClear()
  getMessagingConfig.mockClear()
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getMessagingConfig: (...args: unknown[]) => getMessagingConfig(...(args as [])),
      connectorsGet: (...args: unknown[]) => connectorsGet(...(args as [])),
      connectorsDisconnect: (...args: unknown[]) => connectorsDisconnect(...(args as [])),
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

const GO_CONNECT_EN = i18n.t('connector.toast.goConnect')

describe('POO-512 U3 去连接引导（PAGE-06）', () => {
  // Per-test timeout 15000: happy-dom's RTL polling runs each of these at
  // ~2.5s — bun's default 5s cap is too tight when they run in sequence.
  it('飞书未连接：toast 带「去连接」，点击后打开连接器并聚焦飞书卡；不走设置页', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('connector-market-view')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: i18n.t('sessionMenu.continueInFeishu') }))
    await waitFor(() => expect(toastInfoMock).toHaveBeenCalledTimes(1))

    const toast = lastToast()
    expect(toast?.message).toBe(i18n.t('toast.connectorNotConnected', { name: i18n.t('connector.bundle.feishu.name') }))
    expect(toast?.message).toContain('Feishu')
    expect(toast?.actionLabel).toBe(GO_CONNECT_EN)
    // The Settings page branch is retired for Feishu.
    expect(navigateMock).not.toHaveBeenCalled()

    // 去连接 → the connector tab opens and the FEISHU card takes focus.
    toast?.fire()
    const card = screen.getByTestId('connector-card-feishu')
    // Poll focus by cheap IDENTITY checks. A failing expect().toBe() on two
    // happy-dom elements eagerly builds a giant multi-second diff that
    // BLOCKS the event loop (bun constructs the message at throw time) — the
    // un-act React flush that lands the focus can't run, waitFor's budget
    // starves, and the t=0 snapshot (activeElement = the unflushed element)
    // becomes the reported failure under load. The real assertion runs once,
    // after the poll succeeds.
    await waitFor(() => {
      if (document.activeElement !== card) throw new Error('connector card not focused yet')
    }, { timeout: 5000 })
    expect(document.activeElement).toBe(card)
  }, 15000)

  it('微信未连接：同样的「去连接」动作，点击后聚焦微信卡', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('connector-market-view')).toBeTruthy())

    // 合并 POO-538 后连接器市场卡与菜单项同名（卡面定稿就叫 WeChat / 微信），
    // 取树中最后一个是菜单项（tree 里 market 在前、menu 在后）。
    const wechatMenuButtons = screen.getAllByRole('button', { name: 'WeChat / 微信' })
    fireEvent.click(wechatMenuButtons[wechatMenuButtons.length - 1])
    await waitFor(() => expect(toastInfoMock).toHaveBeenCalledTimes(1))
    const toast = lastToast()
    expect(toast?.message).toBe(i18n.t('toast.connectorNotConnected', { name: i18n.t('connector.bundle.wechat.name') }))
    expect(toast?.actionLabel).toBe(GO_CONNECT_EN)

    toast?.fire()
    const card = screen.getByTestId('connector-card-wechat')
    // Same cheap-identity polling as the Feishu case: expect().toBe() on
    // happy-dom elements builds its giant diff eagerly at throw time.
    await waitFor(() => {
      if (document.activeElement !== card) throw new Error('connector card not focused yet')
    }, { timeout: 5000 })
    expect(document.activeElement).toBe(card)
  }, 15000)

  it('Telegram 未连接：保持既有「去设置」分支不变', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('connector-market-view')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: 'Telegram' }))
    await waitFor(() => expect(toastInfoMock).toHaveBeenCalledTimes(1))
    expect(toastInfoMock.mock.calls[0]?.[0]).toBe(i18n.t('toast.telegramNotConfiguredOpenSettings'))
    expect(navigateMock).toHaveBeenCalledWith('settings/messaging')
  }, 15000)
})
