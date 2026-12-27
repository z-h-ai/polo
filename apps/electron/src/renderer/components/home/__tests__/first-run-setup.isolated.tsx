import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-516 V12 — the first-run SETUP window, isolated (mount recipe mirrors
 * ConnectCard.states.interaction.isolated.tsx / HomePage.c11-layout):
 *
 * - 显示：shouldShowFirstRunSetup() 为真 → 窗居中打开（Radix modal={false}）；
 * - 遮罩透明不拦指针：overlay 带透明 + pointer-events-none 类；
 * - Esc 关：onOpenChange(false) 走同一出口 = dismissFirstRunSetup 落盘；
 * - 关后不再弹：dismiss 落盘后重挂载（shouldShow 回 false）不再出现
 *   （SETUP-05 跳过小窗后不再主动弹）；
 * - 四卡按 CONNECTOR_PACKAGES 序渲染 setup 态「连接」文字胶囊；
 * - 未决态（null）渲染零内容（慢 IPC 不闪窗）。
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'ws-setup', workspaces: [{ id: 'ws-setup' }] }),
  useActiveWorkspace: () => ({ id: 'ws-setup' }),
}))

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

// Register only when no window exists yet (shared bun test process).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const ACCOUNT_ID = 'account-setup'
const SPACE_ID = 'space-setup'
const CONTEXT_KEY = createProductSpaceContextKey(ACCOUNT_ID, SPACE_ID)

const shouldShow = jest.fn(async (..._args: unknown[]): Promise<boolean> => true)
const dismissSetup = jest.fn(async (..._args: unknown[]): Promise<void> => {})
// R2 B1: every exit kicks the background insight run (fire-and-forget).
const insightStart = jest.fn(async (..._args: unknown[]) => ({ started: true }))
const connectorsGet = jest.fn(async (..._args: unknown[]) => [])
const connectorsConnect = jest.fn(async (..._args: unknown[]) => null)
const connectorsDisconnect = jest.fn(async (..._args: unknown[]) => {})
const onConnectorsChanged = jest.fn((..._args: unknown[]) => () => {})

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    shouldShowFirstRunSetup: (...args: unknown[]) => shouldShow(...(args as [])),
    dismissFirstRunSetup: (...args: unknown[]) => dismissSetup(...(args as [])),
    insightStart: (...args: unknown[]) => insightStart(...(args as [])),
    getSetupEntry: async () => ({}),
    connectorsGet: (...args: unknown[]) => connectorsGet(...(args as [])),
    connectorsConnect: (...args: unknown[]) => connectorsConnect(...(args as [])),
    connectorsDisconnect: (...args: unknown[]) => connectorsDisconnect(...(args as [string])),
    onConnectorsChanged: (...args: unknown[]) => onConnectorsChanged(...args),
  },
})

const { cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { FirstRunSetupDialog } = await import('../FirstRunSetupDialog')

function spaceValue() {
  return {
    accountId: ACCOUNT_ID,
    activeProductSpaceId: SPACE_ID,
    activeProductSpace: {
      id: SPACE_ID,
      kind: 'personal',
      name: 'Setup 空间',
      accessMode: 'active',
      payer: { kind: 'account' },
    },
    productSpaces: [],
    allProductSpaces: [],
    personalProductSpaceId: SPACE_ID,
    productSpaceContextKey: CONTEXT_KEY,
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
    children: createElement(I18nextProvider, { i18n }, createElement(FirstRunSetupDialog)),
  }) as ReactElement
}

beforeEach(async (): Promise<void> => {
  shouldShow.mockReset()
  shouldShow.mockImplementation(async () => true)
  dismissSetup.mockClear()
  insightStart.mockClear()
  connectorsGet.mockClear()
  connectorsConnect.mockClear()
  connectorsDisconnect.mockClear()
  onConnectorsChanged.mockClear()
  await i18n.changeLanguage('zh-Hans')
})

afterEach(async (): Promise<void> => {
  cleanup()
  // The assertions pin zh-Hans copy; a shared bun test process must hand the
  // default language back to the NEXT isolated file (ConnectCard.states
  // captures its expected strings at module load).
  await i18n.changeLanguage('en')
})

describe('POO-516 V12 首启 Setup 窗', () => {
  it('shouldShow 为真 → 窗居中打开：标题/副标/继续/隐私行/× 都在', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    expect(screen.getByTestId('first-run-setup-title').textContent).toBe(i18n.t('home.setup.title'))
    expect(screen.getByText(i18n.t('home.setup.subtitle'))).toBeTruthy()
    expect(screen.getByTestId('first-run-setup-continue').textContent).toBe(i18n.t('home.setup.continue'))
    expect(screen.getByText(i18n.t('connector.market.privacy'))).toBeTruthy()
    expect(screen.getByText(i18n.t('home.setup.title'))).toBeTruthy()
  })

  it('遮罩透明不拦指针：modal={false} 下 Radix 不渲染任何遮罩（结构性成立），页面仍可交互', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    // No blocking overlay exists at all — nothing intercepts the pointer.
    expect(document.querySelector('[data-slot="dialog-overlay"]')).toBeNull()
    expect(document.body.className).not.toContain('pointer-events')
    // The window is a sibling layer, not a modal takeover.
    expect(screen.getByTestId('first-run-setup-dialog').getAttribute('aria-modal')).toBeNull()
  })

  it('Esc 关 = 同一出口：dismissFirstRunSetup 落盘且窗关闭', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(dismissSetup).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByTestId('first-run-setup-dialog')).toBeNull())
  })

  it('点 × 与〔继续〕同样落 dismiss 标记（同一出口）', async () => {
    const { unmount } = render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    // × is the shared DialogContent close (sr-only label common.close).
    fireEvent.click(screen.getByText(i18n.t('common.close')))
    await waitFor(() => expect(dismissSetup).toHaveBeenCalledTimes(1))
    unmount()
    cleanup()

    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    fireEvent.click(screen.getByTestId('first-run-setup-continue'))
    await waitFor(() => expect(dismissSetup).toHaveBeenCalledTimes(2))
  })

  it('R2 B1: 〔继续〕与 Esc 出口都触发 insightStart（fire-and-forget，恰一次）', async () => {
    const { unmount } = render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    fireEvent.click(screen.getByTestId('first-run-setup-continue'))
    await waitFor(() => expect(insightStart).toHaveBeenCalledTimes(1))
    expect(dismissSetup).toHaveBeenCalledTimes(1)
    unmount()
    cleanup()

    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(dismissSetup).toHaveBeenCalledTimes(2))
    expect(insightStart).toHaveBeenCalledTimes(2)
    unmount()
    cleanup()
  })

  it('关后不再弹（SETUP-05）：dismiss 后 shouldShow 翻 false，重挂载不出现', async () => {
    const { unmount } = render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    fireEvent.click(screen.getByTestId('first-run-setup-continue'))
    await waitFor(() => expect(dismissSetup).toHaveBeenCalledTimes(1))
    unmount()
    cleanup()

    shouldShow.mockImplementation(async () => false)
    render(tree())
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(screen.queryByTestId('first-run-setup-dialog')).toBeNull()
    unmount()
    cleanup()
  })

  it('四卡按 CONNECTOR_PACKAGES 序渲染 setup 态「连接」文字胶囊', async () => {
    render(tree())
    await waitFor(() => expect(screen.getByTestId('first-run-setup-dialog')).toBeTruthy())
    const { CONNECTOR_PACKAGES } = await import('@polo-ai/shared/connectors')
    const cardIds = CONNECTOR_PACKAGES.map(pkg => pkg.id)
    const rendered = cardIds
      .map(id => screen.getByTestId(`connector-card-${id}`))
      .map(card => card.getAttribute('data-connector-id'))
    expect(rendered).toEqual(cardIds)
    for (const id of cardIds) {
      expect(screen.getByTestId(`connector-setup-connect-${id}`).textContent).toBe(i18n.t('home.setup.state.connect'))
    }
  })

  it('未决态（检查未返回）渲染零内容，检查失败也保持关闭', async () => {
    shouldShow.mockImplementation(async () => new Promise<boolean>(() => {}))
    const { unmount } = render(tree())
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(screen.queryByTestId('first-run-setup-dialog')).toBeNull()
    unmount()
    cleanup()

    shouldShow.mockImplementation(async () => { throw new Error('ipc down') })
    render(tree())
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(screen.queryByTestId('first-run-setup-dialog')).toBeNull()
  })
})
