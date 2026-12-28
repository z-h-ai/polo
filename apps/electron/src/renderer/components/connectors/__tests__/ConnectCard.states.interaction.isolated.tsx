import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { useSetAtom } from 'jotai'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-512 U2 — the connector card states & the confirmed disconnect ask,
 * isolated from the other renderer suites (mount recipe mirrors
 * HomePage.c11-layout.interaction.isolated.ts):
 *
 * - The connected card stacks a NON-interactive「✓ 已连接」pill over the
 *   destructive disconnect button in ONE grid cell: hover (group-hover) or
 *   keyboard focus (focus-visible) fades the pill out and the button in.
 * - The button only ASKS: cancel keeps the row and never calls the RPC;
 *   confirm disconnects and the row disappears; the body sentence follows
 *   the PACKAGE's declared capabilities (飞书 = both harms, 微信 = chat only).
 * - 企微/微信 first-message hint by package declaration + firstInboundAt;
 *   feishu/dingtalk never show it. No administrator small-print anywhere.
 * - auto-rows-fr rows keep the four cards equal-height.
 * - POO-578 U7: the claim-code seat is GONE from the card — an unclaimed
 *   messaging row shows the constant amber「还差一步，发送配对码」button
 *   (hover reveals the absolutely-positioned disconnect to its left, PAIR-14;
 *   hidden it occupies nothing); the pairing dialog itself is exercised by
 *   ConnectorPairingDialog.interaction.isolated.tsx.
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// The connect modals read the committed workspace from the app shell (a real
// provider is app-level) — mock it like HomePage.c11-layout does.
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'ws-u2', workspaces: [{ id: 'ws-u2' }] }),
  useActiveWorkspace: () => ({ id: 'ws-u2' }),
}))

// Register only when no window exists yet (shared bun test process): another
// test file may have registered Happy DOM first.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const ACCOUNT_ID = 'account-u2'
const SPACE_ID = 'space-u2'

let store: ConnectionInstance[] = []
type ChangedPush = { accountId: string; productSpaceId: string; instances: ConnectionInstance[]; lastConnectFailure?: { connectorId: string; reason: string; detail?: string } }
let changedListener: ((update: ChangedPush) => void) | null = null
const connectorsGet = jest.fn(async () => [...store])
const connectorsConnect = jest.fn(async () => null)
const connectorsDisconnect = jest.fn(async (connectorId: string) => {
  store = store.filter(row => row.connectorId !== connectorId)
  pushChanged()
})
const connectorsClaimCode = jest.fn(async (_connectorId: string): Promise<{ code: string; expiresAt: string } | null> => null)

function pushChanged(): void {
  changedListener?.({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, instances: [...store] })
}

/** POO-577 U5: raise a connectors:changed push that carries a connect failure. */
function pushFailure(failure: { connectorId: string; reason: string; detail?: string }): void {
  changedListener?.({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, instances: [...store], lastConnectFailure: failure })
}

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
// POO-577 U5: the mocked sonner handle (mock.module above registered it) —
// the failure-toast tests assert on its calls.
const { toast } = await import('sonner')
const { ConnectorMarketView } = await import('../ConnectorMarketView')
const { ConnectCard } = await import('../ConnectCard')
import { CONNECTOR_PACKAGES } from '@polo-ai/shared/connectors'
const { requestConnectorFocusAtom } = await import('@/atoms/tab-browser')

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
      name: 'U2 空间',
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

/** One-shot probe button that raises a connectorFocusAtom request. */
function FocusProbe({ connectorId }: { connectorId: string }) {
  const focus = useSetAtom(requestConnectorFocusAtom)
  return (
    <button type="button" data-testid="focus-probe" onClick={() => focus(connectorId)}>
      focus
    </button>
  )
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

const HINT_EN = i18n.t('connector.card.firstMessageHint')
const DISCONNECT_EN = i18n.t('connector.card.disconnect')
const WECHAT_TAGLINE_EN = i18n.t('connector.bundle.wechat.tagline')
const FEISHU_TAGLINE_EN = i18n.t('connector.bundle.feishu.tagline')

/** POO-578 U7: the pill+disconnect structure is the CLAIMED connected card —
 * an unclaimed messaging row shows the amber pair button instead (own
 * describe below). These rows carry an owner to pin the original structure. */
function claimed(connectorId: string, extra: Partial<ConnectionInstance> = {}): ConnectionInstance {
  return row(connectorId, 'connected', {
    owner: { ids: [`${connectorId}-owner`], source: 'claim_code', claimedAt: '2026-12-25T00:00:00.000Z' },
    ...extra,
  })
}

describe('POO-512 U2 已连接卡：胶囊与断开按钮两层叠放', () => {
  it('默认只有不可点胶囊：按钮 opacity-0 + pointer-events-none，胶囊 pointer-events-none', async () => {
    await renderMarket([claimed('wechat')])
    const badge = screen.getByTestId('connector-status-badge-wechat')
    expect(badge.textContent).toContain(i18n.t('connector.status.connected'))
    expect(badge.className).toContain('pointer-events-none')
    // The pill is VISIBLE by default: its own opacity-0 token is absent (the
    // group-hover/group-focus-within variants are the fade-out triggers).
    expect(badge.className.split(' ')).not.toContain('opacity-0')
    const button = screen.getByTestId('connector-card-disconnect-wechat')
    expect(button.textContent).toContain(DISCONNECT_EN)
    expect(button.className).toContain('opacity-0')
    expect(button.className).toContain('pointer-events-none')
  })

  it('悬停露出可点断开（group-hover），键盘聚焦露出（focus-visible），胶囊随 group-focus-within 淡出', async () => {
    await renderMarket([claimed('wechat')])
    const button = screen.getByTestId('connector-card-disconnect-wechat')
    expect(button.className).toContain('group-hover:pointer-events-auto')
    expect(button.className).toContain('group-hover:opacity-100')
    expect(button.className).toContain('focus-visible:pointer-events-auto')
    expect(button.className).toContain('focus-visible:opacity-100')
    expect(button.className).toContain('duration-[450ms]')
    const badge = screen.getByTestId('connector-status-badge-wechat')
    expect(badge.className).toContain('group-hover:opacity-0')
    expect(badge.className).toContain('group-focus-within:opacity-0')
  })

  it('先不断：取消后行仍在、零 RPC；断开：确认后按钮回调、行消失回「+」', async () => {
    await renderMarket([claimed('wechat')])
    fireEvent.click(screen.getByTestId('connector-card-disconnect-wechat'))
    const dialog = await screen.findByTestId('connector-disconnect-confirm')
    expect(dialog).toBeTruthy()
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByTestId('connector-disconnect-confirm')).toBeNull())
    // 先不断: the row survives, the RPC was never called.
    expect(connectorsDisconnect).not.toHaveBeenCalled()
    expect(screen.getByTestId('connector-status-badge-wechat')).toBeTruthy()

    // 断开: confirm → the ONE disconnect RPC for this id → row gone.
    fireEvent.click(screen.getByTestId('connector-card-disconnect-wechat'))
    await screen.findByTestId('connector-disconnect-confirm')
    fireEvent.click(screen.getByTestId('confirm-dialog-action'))
    await waitFor(() => expect(screen.queryByTestId('connector-status-badge-wechat')).toBeNull())
    expect(connectorsDisconnect).toHaveBeenCalledTimes(1)
    expect(connectorsDisconnect.mock.calls[0]).toEqual(['wechat'])
    const card = screen.getByTestId('connector-card-wechat')
    expect(card.getAttribute('data-status')).toBe('idle')
    expect(card.querySelector(`button[aria-label="${i18n.t('common.connect')}"]`)).toBeTruthy()
  })

  it('确认框正文按包声明：微信（只 messaging）=对话会停；飞书（data+messaging）=对话停+不再读', async () => {
    await renderMarket([claimed('feishu'), claimed('wechat')])
    const bodyChatOnly = i18n.t('connector.disconnect.bodyChatOnly', { name: i18n.t('connector.bundle.wechat.name') })
    fireEvent.click(screen.getByTestId('connector-card-disconnect-wechat'))
    const dialog = await screen.findByTestId('connector-disconnect-confirm')
    expect(dialog.textContent).toContain(bodyChatOnly)
    expect(dialog.textContent).not.toContain('stop reading')
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByTestId('connector-disconnect-confirm')).toBeNull())

    const bodyBoth = i18n.t('connector.disconnect.bodyDataAndChat', { name: i18n.t('connector.bundle.feishu.name') })
    fireEvent.click(screen.getByTestId('connector-card-disconnect-feishu'))
    const dialog2 = await screen.findByTestId('connector-disconnect-confirm')
    expect(dialog2.textContent).toContain(bodyBoth)
    expect(dialog2.textContent).toContain('conversations in Feishu will stop')
    expect(dialog2.textContent).toContain('stop reading')
    fireEvent.click(screen.getByTestId('confirm-dialog-cancel'))
    await waitFor(() => expect(screen.queryByTestId('connector-disconnect-confirm')).toBeNull())
    expect(connectorsDisconnect).not.toHaveBeenCalled()
  })
})

describe('POO-512 U2 首条提示与管理员小字', () => {
  it('firstInboundAt 缺省显示提示句，存在时恢复说明句；飞书/钉钉从不显示', async () => {
    await renderMarket([
      row('feishu', 'connected'),
      row('wechat', 'connected'),
      row('wecom', 'connected'),
    ])
    // wechat: hint until the first accepted owner message.
    expect(screen.getByTestId('connector-card-wechat').textContent).toContain(HINT_EN)
    expect(screen.getByTestId('connector-card-wechat').textContent).not.toContain(WECHAT_TAGLINE_EN)
    // feishu (data+messaging, firstMessageHint=false) NEVER shows the hint —
    // the one-liner stays the tagline.
    expect(screen.getByTestId('connector-card-feishu').textContent).toContain(FEISHU_TAGLINE_EN)
    expect(screen.getByTestId('connector-card-feishu').textContent).not.toContain(HINT_EN)
    // POO-516 V11: wecom's messaging component is declared now
    // (firstMessageHint=true — the platform forbids Polo speaking first), so
    // its connected row shows the hint exactly like wechat's.
    expect(screen.getByTestId('connector-card-wecom').textContent).toContain(HINT_EN)

    // The first inbound message lands → the tagline is restored.
    act(() => {
      store = [
        row('feishu', 'connected'),
        row('wechat', 'connected', { messaging: { state: 'ready', firstInboundAt: '2026-12-25T00:00:00.000Z' } }),
        row('wecom', 'connected'),
      ]
      pushChanged()
    })
    await waitFor(() => expect(screen.getByTestId('connector-card-wechat').textContent).toContain(WECHAT_TAGLINE_EN))
    expect(screen.getByTestId('connector-card-wechat').textContent).not.toContain(HINT_EN)
  })

  it('未连接卡无管理员小字（POO-512 删除 adminNoteKey）', async () => {
    await renderMarket([])
    for (const id of ['feishu', 'wecom', 'wechat', 'dingtalk']) {
      const card = screen.getByTestId(`connector-card-${id}`)
      expect(card.getAttribute('data-status')).toBe('idle')
      expect(card.textContent).not.toContain('admin')
      expect(card.textContent).not.toContain('管理员')
    }
    expect(document.body.textContent).not.toContain('The first connection needs a one-click admin approval')
    expect(document.body.textContent).not.toContain('管理员')
  })

  it('auto-rows-fr 网格 + 四卡 offsetHeight 相等', async () => {
    await renderMarket([])
    const grid = document.querySelector('[data-testid="connector-market-view"] .grid')
    expect(grid?.className).toContain('auto-rows-fr')
    const heights = ['feishu', 'wecom', 'wechat', 'dingtalk']
      .map(id => screen.getByTestId(`connector-card-${id}`).offsetHeight)
    expect(new Set(heights).size).toBe(1)
  })
})

describe('POO-578 U7 未认主卡：琥珀按钮（卡面无数字）', () => {
  it('已连接 + 包有 messaging + 无 owner → 常驻琥珀按钮 connector-card-pair-*；无数字块、无 claim 拉取', async () => {
    await renderMarket([row('wechat', 'connected')])
    const button = screen.getByTestId('connector-card-pair-wechat')
    expect(button.textContent).toContain(i18n.t('connector.card.pairPending'))
    expect(button.className).toContain('border-info/30')
    expect(button.className).toContain('bg-info/10')
    expect(button.className).toContain('text-info-text')
    // 卡片任何状态不出现数字：数字块删除（手动填写入口已随 U6 从协议面移除）。
    expect(screen.queryByTestId('connector-claim-code-wechat')).toBeNull()
    // 无弹窗未开 → 取码通道零调用（取码只属于弹窗，U7 迁移）。
    expect(connectorsClaimCode).not.toHaveBeenCalled()
    // 说明句不因未认主而改变。
    expect(screen.getByTestId('connector-card-wechat').textContent).toContain(HINT_EN)
  })

  it('owner 出现 → 回到已连接药丸 + 可浮现断开（琥珀按钮消失）', async () => {
    await renderMarket([row('wechat', 'connected')])
    expect(screen.getByTestId('connector-card-pair-wechat')).toBeTruthy()
    act(() => {
      store = [row('wechat', 'connected', {
        owner: { ids: ['wxid-owner'], source: 'claim_code', claimedAt: '2026-12-25T00:00:00.000Z' },
      })]
      pushChanged()
    })
    await waitFor(() => expect(screen.queryByTestId('connector-card-pair-wechat')).toBeNull())
    const badge = screen.getByTestId('connector-status-badge-wechat')
    expect(badge.textContent).toContain(i18n.t('connector.status.connected'))
    expect(screen.getByTestId('connector-card-disconnect-wechat').className).toContain('opacity-0')
  })

  it('PAIR-14: 未认主卡悬停露出「断开连接」（琥珀左侧绝对定位，静止不占位）', async () => {
    await renderMarket([row('wecom', 'connected')])
    const disconnect = screen.getByTestId('connector-card-disconnect-wecom')
    expect(disconnect.textContent).toContain(DISCONNECT_EN)
    // 绝对定位在琥珀按钮左侧：静止时 opacity-0 且不占布局位（复审 P2：
    // 隐藏按钮占格会挤压说明句——右侧槽宽 = 琥珀按钮自身）。
    expect(disconnect.className).toContain('absolute')
    expect(disconnect.className).toContain('right-full')
    expect(disconnect.className).toContain('opacity-0')
    expect(disconnect.className).toContain('pointer-events-none')
    // 悬停 / 键盘聚焦浮现；琥珀按钮恒显（不动）。
    expect(disconnect.className).toContain('group-hover:pointer-events-auto')
    expect(disconnect.className).toContain('group-hover:opacity-100')
    expect(disconnect.className).toContain('focus-visible:opacity-100')
    const amber = screen.getByTestId('connector-card-pair-wecom')
    expect(amber.className).not.toContain('opacity-0')
    // 右侧槽不再按两列预留宽度；定稿图对照：悬停时断开在琥珀左侧、琥珀不动。
    const slot = disconnect.parentElement as HTMLElement
    expect(slot.className).toContain('relative')
    expect(slot.className).not.toContain('grid-cols-[auto_auto]')
    // 未悬停时说明句有完整宽度可用（结构上无隐藏占位）。
    expect(screen.getByTestId('connector-card-wecom').textContent).toContain(HINT_EN)
  })

  it('点击琥珀按钮触发 onRequestPairing（卡片只问不弹）', () => {
    const onRequestPairing = jest.fn()
    render(createElement(I18nextProvider, { i18n }, createElement(ConnectCard, {
      pkg: CONNECTOR_PACKAGES.find(p => p.id === 'wecom')!,
      instance: row('wecom', 'connected'),
      onConnect: () => {},
      onDisconnect: () => {},
      onDisconnectRequest: () => {},
      onRequestPairing,
    })))
    fireEvent.click(screen.getByTestId('connector-card-pair-wecom'))
    expect(onRequestPairing).toHaveBeenCalledTimes(1)
    expect(connectorsClaimCode).not.toHaveBeenCalled()
  })

  it('非 messaging 包（钉钉 data-only）已连接 → 无琥珀按钮，普通已连接药丸', async () => {
    const dingtalk = CONNECTOR_PACKAGES.find(p => p.id === 'dingtalk')
    if (dingtalk?.components.messaging) return // 包清单变化时本用例让位（消息包走琥珀按钮）
    await renderMarket([row('dingtalk', 'connected')])
    expect(screen.queryByTestId('connector-card-pair-dingtalk')).toBeNull()
    expect(screen.getByTestId('connector-status-badge-dingtalk')).toBeTruthy()
  })
})

describe('POO-512 U2 聚焦信号', () => {
  it('connectorFocusAtom 序号变化 → 对应卡滚动入视并获得焦点', async () => {
    store = []
    render(createElement(ProductSpaceProvider, {
      value: spaceValue() as never,
      children: createElement(I18nextProvider, { i18n }, createElement(
        'div',
        null,
        createElement(ConnectorMarketView),
        createElement(FocusProbe, { connectorId: 'dingtalk' }),
      )),
    }) as ReactElement)
    await waitFor(() => expect(screen.getByTestId('connector-market-view')).toBeTruthy())

    fireEvent.click(screen.getByTestId('focus-probe'))
    await waitFor(() => {
      const card = screen.getByTestId('connector-card-dingtalk')
      expect(document.activeElement).toBe(card)
      expect(card.getAttribute('data-connector-id')).toBe('dingtalk')
      expect(card.getAttribute('tabindex')).toBe('-1')
    })
  })
})

// ---------------------------------------------------------------------------
// POO-516 V12 — the ConnectCard 'setup' variant (SETUP-02)
// ---------------------------------------------------------------------------

describe('POO-516 V12 ConnectCard setup 态', () => {
  function setupTree(pkgId: string, status: 'idle' | 'connecting' | 'connected'): ReactElement {
    const pkg = CONNECTOR_PACKAGES.find(p => p.id === pkgId)!
    return createElement(I18nextProvider, { i18n }, createElement(ConnectCard, {
      pkg,
      variant: 'setup',
      instance: status === 'idle' ? null : row(pkgId, status),
      onConnect: () => {},
      onRequestPairing: () => {},
      onDisconnect: () => {},
      onDisconnectRequest: () => {},
    }))
  }

  it('未连显示「连接」文字胶囊（home.setup.state.connect），无「+」', () => {
    render(setupTree('feishu', 'idle'))
    const pill = screen.getByTestId('connector-setup-connect-feishu')
    expect(pill.textContent).toBe(i18n.t('home.setup.state.connect'))
    expect(screen.queryByLabelText(i18n.t('common.connect'))).toBeNull()
  })

  it('连接中显示「正在连接」（setup 文案）+取消，且不出现重开授权按钮', () => {
    render(setupTree('feishu', 'connecting'))
    expect(screen.getByText(i18n.t('home.setup.state.connecting'))).toBeTruthy()
    expect(screen.queryByLabelText(i18n.t('connector.card.reopenAuth'))).toBeNull()
    expect(screen.getByLabelText(i18n.t('connector.card.cancel'))).toBeTruthy()
  })

  it('已连恒绿胶囊：始终可见（无 group-hover 淡出），无断开按钮、无琥珀配对按钮、无首条提示', () => {
    render(setupTree('feishu', 'connected'))
    const badge = screen.getByTestId('connector-status-badge-feishu')
    expect(badge.className.split(' ')).not.toContain('group-hover:opacity-0')
    expect(screen.queryByTestId('connector-card-disconnect-feishu')).toBeNull()
    expect(screen.queryByTestId('connector-card-pair-feishu')).toBeNull()
    expect(screen.queryByText(HINT_EN)).toBeNull()
  })

  it('market 态（默认值）不变：已认主卡仍有可浮现的断开按钮（U7 起未认主消息卡走琥珀按钮）', () => {
    render(createElement(I18nextProvider, { i18n }, createElement(ConnectCard, {
      pkg: CONNECTOR_PACKAGES.find(p => p.id === 'feishu')!,
      instance: row('feishu', 'connected', {
        owner: { ids: ['ou-owner'], source: 'claim_code', claimedAt: '2026-12-25T00:00:00.000Z' },
      }),
      onConnect: () => {},
      onRequestPairing: () => {},
      onDisconnect: () => {},
      onDisconnectRequest: () => {},
    })))
    const badge = screen.getByTestId('connector-status-badge-feishu')
    expect(badge.className.split(' ')).toContain('group-hover:opacity-0')
    expect(screen.getByTestId('connector-card-disconnect-feishu')).toBeTruthy()
    expect(screen.queryByTestId('connector-card-pair-feishu')).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// POO-577 U5 — the failure toast: a「再试一次」action that re-issues the same
// connect, an 8s stay, the detail bucket's sentence when the reason family
// has none, a 3s same-cause dedupe — and a CANCEL surfaces nothing.
// ---------------------------------------------------------------------------

describe('POO-577 U5 失败提示', () => {
  const toastError = (): jest.Mock => toast.error as unknown as jest.Mock

  beforeEach(() => {
    toastError().mockClear()
  })

  it('失败推送 → toast.error 带「再试一次」action；detail 文案优先；点击即重新发起同连接；停留 8 秒', async () => {
    await renderMarket([])
    expect(screen.getByTestId('connector-market-view')).toBeTruthy()
    act(() => {
      pushFailure({ connectorId: 'feishu', reason: 'cli_error', detail: 'tool_error' })
    })
    expect(toast.error).toHaveBeenCalledTimes(1)
    const [message, options] = toastError().mock.calls[0] as [string, { action: { label: string; onClick: () => void }; duration: number }]
    // POO-577 复审 4: the detail bucket speaks FIRST —「官方组件出了问题」
    // must surface even when the reason family has its own sentence.
    expect(message).toBe(i18n.t('connector.fail.detail.toolError', { name: i18n.t('connector.bundle.feishu.name') }))
    expect(options.duration).toBe(8000)
    expect(options.action.label).toBe(i18n.t('connector.fail.retry'))
    expect(connectorsConnect).not.toHaveBeenCalled()
    options.action.onClick()
    // No credentials option — the retry rides the saved flow.
    await waitFor(() => expect(connectorsConnect).toHaveBeenCalledWith('feishu'))
  })

  it('复审 8：已连接时「再试一次」不发 RPC；RPC 拒绝弹出诚实文案而非静默', async () => {
    await renderMarket([])
    // A DIFFERENT cause than the sibling test — the module-level dedupe map
    // persists across tests and would swallow a repeated feishu+cli_error.
    act(() => {
      pushFailure({ connectorId: 'feishu', reason: 'network_error', detail: 'network' })
    })
    const [, options] = toastError().mock.calls[0] as [string, { action: { label: string; onClick: () => void } }]
    // The card is ALREADY connected → the retry is a no-op.
    act(() => {
      store = [row('feishu', 'connected')]
      pushChanged()
    })
    connectorsConnect.mockClear()
    options.action.onClick()
    expect(connectorsConnect).not.toHaveBeenCalled()
    // Not connected anymore → the retry fires; a rejected RPC surfaces the
    // SAME honest copy the manual click path uses (never unhandled).
    act(() => {
      store = []
      pushChanged()
    })
    connectorsConnect.mockImplementationOnce(async () => {
      throw new Error('CONNECT_CLI_MISSING')
    })
    options.action.onClick()
    await waitFor(() => expect(toastError()).toHaveBeenLastCalledWith(i18n.t('connector.feishu.connectFailed')))
    expect(connectorsConnect).toHaveBeenCalledWith('feishu')
  })

  it('复审 11：去重窗口过后同因可再弹（接缝缩窗验证）', async () => {
    const { setFailureToastDedupeMsForTests } = await import('@/hooks/useConnectors')
    try {
      setFailureToastDedupeMsForTests(0)
      await renderMarket([])
      const before = toastError().mock.calls.length
      act(() => {
        pushFailure({ connectorId: 'wecom', reason: 'network_error', detail: 'network' })
        pushFailure({ connectorId: 'wecom', reason: 'network_error', detail: 'network' })
      })
      // Window 0 → both pushes surface (the production 3s window keeps one).
      expect(toastError().mock.calls.length).toBe(before + 2)
    } finally {
      setFailureToastDedupeMsForTests(null)
    }
  })

  it('原因族没有文案时按 detail 选人话：wecom timeout + qr_expired → 二维码过期句', async () => {
    await renderMarket([])
    act(() => {
      pushFailure({ connectorId: 'wecom', reason: 'timeout', detail: 'qr_expired' })
    })
    expect(toast.error).toHaveBeenCalledTimes(1)
    const [message, options] = toastError().mock.calls[0] as [string, { action: { label: string; onClick: () => void } }]
    expect(message).toBe(i18n.t('connector.fail.detail.qrExpired'))
    expect(options.action.label).toBe(i18n.t('connector.fail.retry'))
  })

  it('取消（user_cancelled）不弹任何提示', async () => {
    await renderMarket([])
    act(() => {
      pushFailure({ connectorId: 'dingtalk', reason: 'user_cancelled' })
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('同因去重：同一 connector+reason(+detail) 3 秒内只弹一次', async () => {
    await renderMarket([])
    const before = toastError().mock.calls.length
    act(() => {
      pushFailure({ connectorId: 'dingtalk', reason: 'cli_error', detail: 'tool_error' })
      pushFailure({ connectorId: 'dingtalk', reason: 'cli_error', detail: 'tool_error' })
    })
    expect(toastError().mock.calls.length).toBe(before + 1)
    // A DIFFERENT cause still surfaces its own toast.
    act(() => {
      pushFailure({ connectorId: 'dingtalk', reason: 'spawn_failed' })
    })
    expect(toastError().mock.calls.length).toBe(before + 2)
  })

  it('二轮 4⑧：非零去重窗口内只弹一次，窗口过后同因可再弹', async () => {
    const { setFailureToastDedupeMsForTests } = await import('@/hooks/useConnectors')
    try {
      setFailureToastDedupeMsForTests(80)
      await renderMarket([])
      const before = toastError().mock.calls.length
      act(() => {
        pushFailure({ connectorId: 'dingtalk', reason: 'timeout', detail: 'qr_expired' })
        pushFailure({ connectorId: 'dingtalk', reason: 'timeout', detail: 'qr_expired' })
      })
      // Inside the (shortened, non-zero) window: ONE toast.
      expect(toastError().mock.calls.length).toBe(before + 1)
      await new Promise((resolve) => setTimeout(resolve, 140))
      act(() => {
        pushFailure({ connectorId: 'dingtalk', reason: 'timeout', detail: 'qr_expired' })
      })
      // The window lapsed → the same cause surfaces again.
      expect(toastError().mock.calls.length).toBe(before + 2)
    } finally {
      setFailureToastDedupeMsForTests(null)
    }
  })

  it('卡片高度不变（既有用例回归）：失败推送后四卡 offsetHeight 仍相等', async () => {
    await renderMarket([row('dingtalk', 'connecting')])
    act(() => {
      pushFailure({ connectorId: 'dingtalk', reason: 'cli_error' })
      store = []
      pushChanged()
    })
    await waitFor(() => expect(screen.getByTestId('connector-card-dingtalk').getAttribute('data-status')).toBe('idle'))
    const grid = document.querySelector('[data-testid="connector-market-view"] .grid')
    expect(grid?.className).toContain('auto-rows-fr')
    const heights = ['feishu', 'wecom', 'wechat', 'dingtalk']
      .map(id => screen.getByTestId(`connector-card-${id}`).offsetHeight)
    expect(new Set(heights).size).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// POO-577 U5 — the failure toast: a「再试一次」action that re-issues the same
// connect, an 8s stay, the detail bucket's sentence when the reason family
// has none, a 3s same-cause dedupe — and a CANCEL surfaces nothing.
// ---------------------------------------------------------------------------

describe('POO-577 U5 失败提示', () => {
  const toastError = (): jest.Mock => toast.error as unknown as jest.Mock

  beforeEach(() => {
    toastError().mockClear()
  })

  it('失败推送 → toast.error 带「再试一次」action；detail 文案优先；点击即重新发起同连接；停留 8 秒', async () => {
    await renderMarket([])
    expect(screen.getByTestId('connector-market-view')).toBeTruthy()
    act(() => {
      pushFailure({ connectorId: 'feishu', reason: 'cli_error', detail: 'tool_error' })
    })
    expect(toast.error).toHaveBeenCalledTimes(1)
    const [message, options] = toastError().mock.calls[0] as [string, { action: { label: string; onClick: () => void }; duration: number }]
    // POO-577 复审 4: the detail bucket speaks FIRST —「官方组件出了问题」
    // must surface even when the reason family has its own sentence.
    expect(message).toBe(i18n.t('connector.fail.detail.toolError', { name: i18n.t('connector.bundle.feishu.name') }))
    expect(options.duration).toBe(8000)
    expect(options.action.label).toBe(i18n.t('connector.fail.retry'))
    expect(connectorsConnect).not.toHaveBeenCalled()
    options.action.onClick()
    // No credentials option — the retry rides the saved flow.
    await waitFor(() => expect(connectorsConnect).toHaveBeenCalledWith('feishu', undefined))
  })

  it('复审 8：已连接时「再试一次」不发 RPC；RPC 拒绝弹出诚实文案而非静默', async () => {
    await renderMarket([])
    // A DIFFERENT cause than the sibling test — the module-level dedupe map
    // persists across tests and would swallow a repeated feishu+cli_error.
    act(() => {
      pushFailure({ connectorId: 'feishu', reason: 'network_error', detail: 'network' })
    })
    const [, options] = toastError().mock.calls[0] as [string, { action: { label: string; onClick: () => void } }]
    // The card is ALREADY connected → the retry is a no-op.
    act(() => {
      store = [row('feishu', 'connected')]
      pushChanged()
    })
    connectorsConnect.mockClear()
    options.action.onClick()
    expect(connectorsConnect).not.toHaveBeenCalled()
    // Not connected anymore → the retry fires; a rejected RPC surfaces the
    // SAME honest copy the manual click path uses (never unhandled).
    act(() => {
      store = []
      pushChanged()
    })
    connectorsConnect.mockImplementationOnce(async () => {
      throw new Error('CONNECT_CLI_MISSING')
    })
    options.action.onClick()
    await waitFor(() => expect(toastError()).toHaveBeenLastCalledWith(i18n.t('connector.feishu.connectFailed')))
    expect(connectorsConnect).toHaveBeenCalledWith('feishu', undefined)
  })

  it('复审 11：去重窗口过后同因可再弹（接缝缩窗验证）', async () => {
    const { setFailureToastDedupeMsForTests } = await import('@/hooks/useConnectors')
    try {
      setFailureToastDedupeMsForTests(0)
      await renderMarket([])
      const before = toastError().mock.calls.length
      act(() => {
        pushFailure({ connectorId: 'wecom', reason: 'network_error', detail: 'network' })
        pushFailure({ connectorId: 'wecom', reason: 'network_error', detail: 'network' })
      })
      // Window 0 → both pushes surface (the production 3s window keeps one).
      expect(toastError().mock.calls.length).toBe(before + 2)
    } finally {
      setFailureToastDedupeMsForTests(null)
    }
  })

  it('原因族没有文案时按 detail 选人话：wecom timeout + qr_expired → 二维码过期句', async () => {
    await renderMarket([])
    act(() => {
      pushFailure({ connectorId: 'wecom', reason: 'timeout', detail: 'qr_expired' })
    })
    expect(toast.error).toHaveBeenCalledTimes(1)
    const [message, options] = toastError().mock.calls[0] as [string, { action: { label: string; onClick: () => void } }]
    expect(message).toBe(i18n.t('connector.fail.detail.qrExpired'))
    expect(options.action.label).toBe(i18n.t('connector.fail.retry'))
  })

  it('取消（user_cancelled）不弹任何提示', async () => {
    await renderMarket([])
    act(() => {
      pushFailure({ connectorId: 'dingtalk', reason: 'user_cancelled' })
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('同因去重：同一 connector+reason(+detail) 3 秒内只弹一次', async () => {
    await renderMarket([])
    const before = toastError().mock.calls.length
    act(() => {
      pushFailure({ connectorId: 'dingtalk', reason: 'cli_error', detail: 'tool_error' })
      pushFailure({ connectorId: 'dingtalk', reason: 'cli_error', detail: 'tool_error' })
    })
    expect(toastError().mock.calls.length).toBe(before + 1)
    // A DIFFERENT cause still surfaces its own toast.
    act(() => {
      pushFailure({ connectorId: 'dingtalk', reason: 'spawn_failed' })
    })
    expect(toastError().mock.calls.length).toBe(before + 2)
  })

  it('二轮 4⑧：非零去重窗口内只弹一次，窗口过后同因可再弹', async () => {
    const { setFailureToastDedupeMsForTests } = await import('@/hooks/useConnectors')
    try {
      setFailureToastDedupeMsForTests(80)
      await renderMarket([])
      const before = toastError().mock.calls.length
      act(() => {
        pushFailure({ connectorId: 'dingtalk', reason: 'timeout', detail: 'qr_expired' })
        pushFailure({ connectorId: 'dingtalk', reason: 'timeout', detail: 'qr_expired' })
      })
      // Inside the (shortened, non-zero) window: ONE toast.
      expect(toastError().mock.calls.length).toBe(before + 1)
      await new Promise((resolve) => setTimeout(resolve, 140))
      act(() => {
        pushFailure({ connectorId: 'dingtalk', reason: 'timeout', detail: 'qr_expired' })
      })
      // The window lapsed → the same cause surfaces again.
      expect(toastError().mock.calls.length).toBe(before + 2)
    } finally {
      setFailureToastDedupeMsForTests(null)
    }
  })

  it('卡片高度不变（既有用例回归）：失败推送后四卡 offsetHeight 仍相等', async () => {
    await renderMarket([row('dingtalk', 'connecting')])
    act(() => {
      pushFailure({ connectorId: 'dingtalk', reason: 'cli_error' })
      store = []
      pushChanged()
    })
    await waitFor(() => expect(screen.getByTestId('connector-card-dingtalk').getAttribute('data-status')).toBe('idle'))
    const grid = document.querySelector('[data-testid="connector-market-view"] .grid')
    expect(grid?.className).toContain('auto-rows-fr')
    const heights = ['feishu', 'wecom', 'wechat', 'dingtalk']
      .map(id => screen.getByTestId(`connector-card-${id}`).offsetHeight)
    expect(new Set(heights).size).toBe(1)
  })
})
