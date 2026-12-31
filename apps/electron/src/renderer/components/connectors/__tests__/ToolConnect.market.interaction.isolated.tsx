import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import {
  getToolConnectorPackage,
  type ConnectionInstance,
  type ToolConnectorPackage,
} from '@polo-ai/shared/connectors'
import { createProductSpaceContextKey } from '@/lib/product-space-storage'
import { ProductSpaceProvider } from '@/context/ProductSpaceContext'

/**
 * POO-638 card C — the market's dual sections (双区) and the 应用连接 card +
 * credential wizard, isolated (mount recipe mirrors
 * ConnectCard.states.interaction.isolated.tsx):
 *
 * - The messaging section keeps the FOUR messaging cards and their catalog
 *   page order (feishu/wecom/wechat/dingtalk) — the e2e page-order contract;
 *   the tool cards carry `data-tool-connector-id` so the messaging
 *   enumeration never widens.
 * - With production data (every seat probe:pending) the 应用连接 section
 *   renders the empty-state line and NO tool cards.
 * - ToolConnectCard: endpoint-shaped hint (http → dataHint, stdio →
 *   chatComingSoon), sourceNote for non-official seats, hover-revealed
 *   disconnect that only ASKS.
 * - ToolConnectWizard: apikey fields → CONNECT_TOOL {connectorId, fields};
 *   success lingers and closes; the CHANGED push failure paints the inline
   * bucket copy (keyInvalid / toolOauthFailed) even when the RPC rejection
 *   races it; oauth waiting is cancellable (cancelToolOAuth) and a user
 *   cancel surfaces NOTHING.
 * - useConnectors: tool failures toast the NAME-FREE reason sentence only
 *   when the wizard is not holding the seat, and the toast's「再试一次」
 *   opens the WIZARD (never connectorsConnect with a tool id).
 */

// Bun does not execute Vite import.meta.glob in the theme loader.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

// The connect modals read the committed workspace from the app shell (a real
// provider is app-level) — mock it like ConnectCard.states does.
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => ({ activeWorkspaceId: 'ws-tcc', workspaces: [{ id: 'ws-tcc' }] }),
  useActiveWorkspace: () => ({ id: 'ws-tcc' }),
}))

// Register only when no window exists yet (shared bun test process): another
// test file may have registered Happy DOM first.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
setupI18n()

const ACCOUNT_ID = 'account-tcc'
const SPACE_ID = 'space-tcc'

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
const connectorsConnectTool = jest.fn(async (_request: { connectorId: string; fields?: Record<string, string> }): Promise<ConnectionInstance | null> => null)
const connectorsStartToolOAuth = jest.fn(async (_connectorId: string): Promise<void> => {})
const connectorsCancelToolOAuth = jest.fn(async (_connectorId: string): Promise<void> => {})

function pushChanged(): void {
  changedListener?.({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, instances: [...store] })
}

/** Raise a connectors:changed push that carries a connect failure. */
function pushFailure(failure: { connectorId: string; reason: string; detail?: string }): void {
  changedListener?.({ accountId: ACCOUNT_ID, productSpaceId: SPACE_ID, instances: [...store], lastConnectFailure: failure })
}

mock.module('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { toast } = await import('sonner')
const { ConnectorMarketView } = await import('../ConnectorMarketView')
const { ToolConnectCard } = await import('../ToolConnectCard')
const { ToolConnectWizard } = await import('../ToolConnectWizard')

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
      name: 'TCC 空间',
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

const TIANYANCHA = getToolConnectorPackage('tianyancha')!
const WEREAD = getToolConnectorPackage('weread')!
const GITHUB = getToolConnectorPackage('github')!
const KDOCS = getToolConnectorPackage('kdocs')!

beforeEach(async () => {
  store = []
  changedListener = null
  connectorsGet.mockClear()
  connectorsConnect.mockClear()
  connectorsDisconnect.mockClear()
  connectorsClaimCode.mockClear()
  connectorsConnectTool.mockReset()
  connectorsConnectTool.mockImplementation(async () => null)
  connectorsStartToolOAuth.mockReset()
  connectorsStartToolOAuth.mockImplementation(async () => {})
  connectorsCancelToolOAuth.mockClear()
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      connectorsGet: (...args: unknown[]) => connectorsGet(...(args as [])),
      connectorsConnect: (...args: unknown[]) => connectorsConnect(...(args as [])),
      connectorsDisconnect: (...args: unknown[]) => connectorsDisconnect(...(args as [string])),
      connectorsClaimCode: (...args: unknown[]) => connectorsClaimCode(...(args as [string])),
      connectorsConnectTool: (...args: unknown[]) => connectorsConnectTool(...(args as [{ connectorId: string; fields?: Record<string, string> }])),
      connectorsStartToolOAuth: (...args: unknown[]) => connectorsStartToolOAuth(...(args as [string])),
      connectorsCancelToolOAuth: (...args: unknown[]) => connectorsCancelToolOAuth(...(args as [string])),
      onConnectorsChanged: (callback: typeof changedListener) => {
        changedListener = callback
        return () => { changedListener = null }
      },
    },
  })
  await i18n.changeLanguage('en')
})

afterEach(cleanup)

// ---------------------------------------------------------------------------
// TCC-01 — the dual sections
// ---------------------------------------------------------------------------

describe('POO-638 TCC-01 市场页双区', () => {
  it('消息通道区标题 + 四卡在消息区里，目录页序 feishu/wecom/wechat/dingtalk 不变', async () => {
    await renderMarket([])
    const messaging = screen.getByTestId('connector-market-section-messaging')
    expect(messaging.textContent).toContain(i18n.t('connector.market.section.messaging'))
    // The data-connector-id enumeration stays EXACTLY the four messaging ids
    // in market order (易错②: tool cards never carry data-connector-id).
    const ids = Array.from(document.querySelectorAll('[data-connector-id]')).map(el => el.getAttribute('data-connector-id'))
    expect(ids).toEqual(['feishu', 'wecom', 'wechat', 'dingtalk'])
    // The four cards physically live INSIDE the messaging section.
    for (const id of ['feishu', 'wecom', 'wechat', 'dingtalk']) {
      expect(messaging.querySelector(`[data-connector-id="${id}"]`)).toBeTruthy()
    }
  })

  it('应用连接区标题渲染；LISTED 含已 verified 席（kdocs）→ 工具卡渲染、无空态行', async () => {
    // Card E flipped kdocs (TC06 acceptance record), so production LISTED is
    // now exactly [kdocs] — pinned by the shared tool-package-consistency
    // tripwire, not here. This test mounts the market against that production
    // truth and asserts the non-empty branch: the kdocs tool card renders and
    // the empty-state line does not. The empty branch (LISTED.length === 0)
    // is the ternary's else arm; its copy is pinned by locale parity.
    await renderMarket([])
    const apps = screen.getByTestId('connector-market-section-apps')
    expect(apps.textContent).toContain(i18n.t('connector.market.section.apps'))
    expect(screen.queryByTestId('connector-market-section-apps-empty')).toBeNull()
    const toolCards = document.querySelectorAll('[data-tool-connector-id]')
    expect(Array.from(toolCards).map(el => el.getAttribute('data-tool-connector-id'))).toEqual(['kdocs'])
    // The messaging enumeration never widens into the tool-card selector.
    expect(document.querySelectorAll('[data-connector-id]').length).toBe(4)
  })
})

// ---------------------------------------------------------------------------
// TCC-02 — the tool card copy matrix
// ---------------------------------------------------------------------------

describe('POO-638 TCC-02 ToolConnectCard', () => {
  function cardTree(pkg: ToolConnectorPackage, connected = false): ReactElement {
    return createElement(I18nextProvider, { i18n }, createElement(ToolConnectCard, {
      pkg,
      connected,
      onConnect: () => {},
      onDisconnectRequest: () => {},
    }))
  }

  it('根属性独立：data-tool-connector-id + tool-connector-card- 前缀，绝不带 data-connector-id', () => {
    render(cardTree(TIANYANCHA))
    const card = screen.getByTestId('tool-connector-card-tianyancha')
    expect(card.getAttribute('data-tool-connector-id')).toBe('tianyancha')
    expect(card.getAttribute('data-status')).toBe('idle')
    expect(card.hasAttribute('data-connector-id')).toBe(false)
  })

  it('http apikey 席（天眼查）：连接按钮 + dataHint 句；官方席无 sourceNote', () => {
    render(cardTree(TIANYANCHA))
    expect(screen.getByTestId('tool-connector-connect-tianyancha').textContent).toBe(i18n.t('connector.tool.card.connect'))
    expect(screen.getByTestId('tool-connector-card-tianyancha').textContent)
      .toContain(i18n.t('connector.tool.card.dataHint', { name: i18n.t('connector.tool.tianyancha.name') }))
    expect(screen.getByTestId('tool-connector-card-tianyancha').textContent)
      .not.toContain(i18n.t('connector.tool.card.chatComingSoon'))
    expect(TIANYANCHA.trust.origin).toBe('official')
  })

  it('stdio 第三方席（微读）：chatComingSoon 句 + sourceNote 可见', () => {
    render(cardTree(WEREAD))
    const card = screen.getByTestId('tool-connector-card-weread')
    expect(card.textContent).toContain(i18n.t('connector.tool.card.chatComingSoon'))
    expect(card.textContent).toContain(i18n.t('connector.tool.weread.sourceNote'))
    expect(card.textContent).not.toContain(i18n.t('connector.tool.card.dataHint'))
  })

  it('已连接：绿色「已连接」药丸 + 悬停浮现断开按钮，点击只 ASK（onDisconnectRequest）', () => {
    const onDisconnectRequest = jest.fn()
    render(createElement(I18nextProvider, { i18n }, createElement(ToolConnectCard, {
      pkg: TIANYANCHA,
      connected: true,
      onConnect: () => {},
      onDisconnectRequest,
    })))
    const card = screen.getByTestId('tool-connector-card-tianyancha')
    expect(card.getAttribute('data-status')).toBe('connected')
    const badge = screen.getByTestId('tool-connector-status-badge-tianyancha')
    expect(badge.textContent).toContain(i18n.t('connector.tool.card.connected'))
    expect(badge.className).toContain('group-hover:opacity-0')
    const button = screen.getByTestId('tool-connector-card-disconnect-tianyancha')
    expect(button.textContent).toContain(i18n.t('connector.tool.card.disconnect'))
    expect(button.className).toContain('opacity-0')
    expect(button.className).toContain('group-hover:pointer-events-auto')
    expect(screen.queryByTestId('tool-connector-connect-tianyancha')).toBeNull()
    fireEvent.click(button)
    expect(onDisconnectRequest).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// TCC-03/04 — the credential wizard state machine
// ---------------------------------------------------------------------------

describe('POO-638 TCC-03 ToolConnectWizard 密钥表单', () => {
  function wizardTree(pkg: ToolConnectorPackage, failure: Parameters<typeof ToolConnectWizard>[0]['failure'] = null): ReactElement {
    return createElement(I18nextProvider, { i18n }, createElement(ToolConnectWizard, {
      open: true,
      pkg,
      failure,
      onOpenChange: onWizardOpenChange,
    })) as ReactElement
  }
  const onWizardOpenChange = jest.fn((_open: boolean) => {})

  beforeEach(() => {
    onWizardOpenChange.mockClear()
  })

  it('apikey：必填为空时提交禁用；填密钥 → CONNECT_TOOL {connectorId, fields}；成功 → success → 自动关', async () => {
    connectorsConnectTool.mockImplementation(async () => row('tianyancha', 'connected'))
    render(wizardTree(TIANYANCHA))
    expect(screen.getByTestId('tool-connect-wizard').getAttribute('data-tool-connector-id')).toBe('tianyancha')
    expect((screen.getByTestId('tool-wizard-field-apiKey') as HTMLInputElement).type).toBe('password')
    const submit = screen.getByTestId('tool-wizard-submit') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.input(screen.getByTestId('tool-wizard-field-apiKey'), { target: { value: 'tyc-valid-key' } })
    expect(submit.disabled).toBe(false)
    fireEvent.click(submit)
    expect(screen.getByTestId('tool-wizard-validating')).toBeTruthy()
    await waitFor(() => expect(connectorsConnectTool).toHaveBeenCalledWith({ connectorId: 'tianyancha', fields: { apiKey: 'tyc-valid-key' } }))
    await waitFor(() => expect(screen.getByTestId('tool-wizard-success').textContent).toContain(i18n.t('connector.tool.wizard.success', { name: i18n.t('connector.tool.tianyancha.name') })))
    // The connected state lingers, then the wizard closes itself.
    await waitFor(() => expect(onWizardOpenChange).toHaveBeenCalledWith(false), { timeout: 3000 })
  }, 10000)

  it('失败：RPC 拒绝 + 推送 detail=key_invalid → 内联 keyInvalid 句（带真实席位名），回表单可重试', async () => {
    connectorsConnectTool.mockImplementation(async () => { throw new Error('CONNECTORS_TOOL_CONNECT_FAILED') })
    render(wizardTree(TIANYANCHA, { connectorId: 'tianyancha', reason: 'auth_failed', detail: 'key_invalid' }))
    fireEvent.input(screen.getByTestId('tool-wizard-field-apiKey'), { target: { value: 'tyc-bad-key' } })
    fireEvent.click(screen.getByTestId('tool-wizard-submit'))
    const error = await screen.findByTestId('tool-wizard-error')
    expect(error.textContent).toBe(i18n.t('connector.fail.detail.keyInvalid', { name: i18n.t('connector.tool.tianyancha.name') }))
    // Back on the credentials step: the form (and submit) is reachable again.
    expect(screen.getByTestId('tool-wizard-submit')).toBeTruthy()
    expect(screen.queryByTestId('tool-wizard-success')).toBeNull()
  })

  it('竞态通道：RPC 未决时推送先到 → 推送即上桶文案（effect 主通道）', async () => {
    // A holder (not a bare let) — TS cannot see the executor's assignment,
    // so a bare `release` narrows to null at the call site.
    const gate: { release: (() => void) | null } = { release: null }
    connectorsConnectTool.mockImplementation(async () => new Promise<ConnectionInstance | null>(resolve => {
      gate.release = () => resolve(null)
    }))
    const { rerender } = render(wizardTree(TIANYANCHA))
    fireEvent.input(screen.getByTestId('tool-wizard-field-apiKey'), { target: { value: 'tyc-some-key' } })
    fireEvent.click(screen.getByTestId('tool-wizard-submit'))
    await waitFor(() => expect(screen.getByTestId('tool-wizard-validating')).toBeTruthy())
    // The CHANGED push lands while the RPC is still pending.
    rerender(wizardTree(TIANYANCHA, { connectorId: 'tianyancha', reason: 'network_error', detail: 'network' }))
    const error = await screen.findByTestId('tool-wizard-error')
    expect(error.textContent).toBe(i18n.t('connector.fail.detail.network', { name: i18n.t('connector.tool.tianyancha.name') }))
    gate.release?.()
  })

  it('none 席（金山文档）：零字段，直接连接，fields 不携带', async () => {
    connectorsConnectTool.mockImplementation(async () => row('kdocs', 'connected'))
    render(wizardTree(KDOCS))
    expect(screen.queryByTestId(/^tool-wizard-field-/)).toBeNull()
    fireEvent.click(screen.getByTestId('tool-wizard-submit'))
    await waitFor(() => expect(connectorsConnectTool).toHaveBeenCalledWith({ connectorId: 'kdocs' }))
  })
})

describe('POO-638 TCC-04 ToolConnectWizard OAuth 等待步', () => {
  function wizardTree(pkg: ToolConnectorPackage, failure: Parameters<typeof ToolConnectWizard>[0]['failure'] = null): ReactElement {
    return createElement(I18nextProvider, { i18n }, createElement(ToolConnectWizard, {
      open: true,
      pkg,
      failure,
      onOpenChange,
    })) as ReactElement
  }
  const onOpenChange = jest.fn((_open: boolean) => {})

  beforeEach(() => {
    onOpenChange.mockClear()
  })

  it('oauth 席（GitHub）：intro + 授权入口 → 等待步可取消（cancelToolOAuth + 关闭）', async () => {
    // The flow stays pending while the user sits on the waiting step.
    connectorsStartToolOAuth.mockImplementation(async () => new Promise<void>(() => {}))
    render(wizardTree(GITHUB))
    expect(screen.queryByTestId(/^tool-wizard-field-/)).toBeNull()
    const start = screen.getByTestId('tool-wizard-oauth-start')
    expect(start.textContent).toBe(i18n.t('connector.tool.wizard.oauth.start', { name: i18n.t('connector.tool.github.name') }))
    fireEvent.click(start)
    const waiting = await screen.findByTestId('tool-wizard-oauth-waiting')
    expect(waiting.textContent).toContain(i18n.t('connector.tool.wizard.oauth.waiting', { name: i18n.t('connector.tool.github.name') }))
    await waitFor(() => expect(connectorsStartToolOAuth).toHaveBeenCalledWith('github'))
    // Cancel: cancelToolOAuth rides, then the wizard closes.
    fireEvent.click(screen.getByTestId('tool-wizard-cancel'))
    await waitFor(() => expect(connectorsCancelToolOAuth).toHaveBeenCalledWith('github'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('用户取消（reject OAuth flow cancelled）→ 回表单，零错误框、零推送文案', async () => {
    connectorsStartToolOAuth.mockImplementation(async () => { throw new Error('OAuth flow cancelled') })
    render(wizardTree(GITHUB))
    fireEvent.click(screen.getByTestId('tool-wizard-oauth-start'))
    await screen.findByTestId('tool-wizard-oauth-waiting')
    await waitFor(() => expect(screen.getByTestId('tool-wizard-oauth-start')).toBeTruthy())
    expect(screen.queryByTestId('tool-wizard-error')).toBeNull()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  it('oauth 链路失败（推送 tool_oauth_failed）→ 内联 reason 专属句；提交入口恢复', async () => {
    connectorsStartToolOAuth.mockImplementation(async () => { throw new Error('No OAuth metadata found') })
    render(wizardTree(GITHUB, { connectorId: 'github', reason: 'tool_oauth_failed' }))
    fireEvent.click(screen.getByTestId('tool-wizard-oauth-start'))
    const error = await screen.findByTestId('tool-wizard-error')
    expect(error.textContent).toBe(i18n.t('connector.fail.reason.toolOauthFailed'))
    expect(screen.getByTestId('tool-wizard-oauth-start')).toBeTruthy()
  })

  it('oauth resolve（授权完成）→ CONNECT_TOOL {connectorId}（零 fields）→ success（OAuth 席 happy path，TC05 对齐）', async () => {
    // The flow pends on the waiting step until card B's token handoff
    // resolves it Main-side.
    const gate: { release: (() => void) | null } = { release: null }
    connectorsStartToolOAuth.mockImplementation(async () => new Promise<void>(resolve => { gate.release = resolve }))
    connectorsConnectTool.mockImplementation(async () => row('github', 'connected'))
    render(wizardTree(GITHUB))
    fireEvent.click(screen.getByTestId('tool-wizard-oauth-start'))
    await screen.findByTestId('tool-wizard-oauth-waiting')
    // Card B resolves → the wizard drives the connect RPC itself with the
    // bare seat id (an oauth seat carries no fields).
    await act(async () => { gate.release?.() })
    await waitFor(() => expect(connectorsConnectTool).toHaveBeenCalledWith({ connectorId: 'github' }))
    await waitFor(() => expect(screen.getByTestId('tool-wizard-success')).toBeTruthy())
    // Nothing was cancelled — the flow completed.
    expect(connectorsCancelToolOAuth).not.toHaveBeenCalled()
  })

  it('取消意图已置 → reject 文案任意也零文案回表单（意图判据首选，字面量仅兜底）', async () => {
    const gate: { reject: ((error: Error) => void) | null } = { reject: null }
    connectorsStartToolOAuth.mockImplementation(async () => new Promise<void>((_resolve, reject) => { gate.reject = reject }))
    render(wizardTree(GITHUB))
    fireEvent.click(screen.getByTestId('tool-wizard-oauth-start'))
    await screen.findByTestId('tool-wizard-oauth-waiting')
    // The user cancels: the intent is recorded and the cancel RPC rides
    // (the isolated mount keeps the open prop true, so the reject lands in
    // the SAME session — as it can in the real close window before the
    // parent's state update re-renders).
    fireEvent.click(screen.getByTestId('tool-wizard-cancel'))
    await waitFor(() => expect(connectorsCancelToolOAuth).toHaveBeenCalledWith('github'))
    // Card B tears the flow down with an ARBITRARY copy — the intent
    // criterion, not the literal, must keep this silent.
    await act(async () => { gate.reject?.(new Error('flow torn down (host id 42)')) })
    expect(screen.queryByTestId('tool-wizard-error')).toBeNull()
    expect(screen.getByTestId('tool-wizard-oauth-start')).toBeTruthy()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

// ---------------------------------------------------------------------------
// useConnectors — tool failure surfacing (评审修订 4口径)
// ---------------------------------------------------------------------------

describe('POO-638 工具失败提示（向导内联 + 名字免裸键 toast）', () => {
  const toastError = (): jest.Mock => toast.error as unknown as jest.Mock

  beforeEach(() => {
    toastError().mockClear()
  })

  it('向导未开：工具失败只弹 reason 专属句/通用句（无 {{name}}、无裸键），action 再试一次打开向导', async () => {
    await renderMarket([])
    act(() => {
      pushFailure({ connectorId: 'tianyancha', reason: 'auth_failed', detail: 'key_invalid' })
    })
    expect(toastError()).toHaveBeenCalledTimes(1)
    const [message, options] = toastError().mock.calls[0] as [string, { action: { label: string; onClick: () => void }; duration: number }]
    // NOT the {{name}} detail sentence (bare-key hazard) — the generic
    // name-free sentence instead; the wizard owns the bucket copy.
    expect(message).toBe(i18n.t('connector.fail.generic'))
    expect(message).not.toContain('connector.bundle.')
    expect(options.duration).toBe(8000)
    options.action.onClick()
    // The retry opens the WIZARD, never connectorsConnect with a tool id.
    await waitFor(() => expect(screen.getByTestId('tool-connect-wizard')).toBeTruthy())
    expect(screen.getByTestId('tool-connect-wizard').getAttribute('data-tool-connector-id')).toBe('tianyancha')
    expect(connectorsConnect).not.toHaveBeenCalled()
  })

  it('tool_oauth_failed 推送 → toast 用 reason 专属句', async () => {
    await renderMarket([])
    act(() => {
      pushFailure({ connectorId: 'github', reason: 'tool_oauth_failed' })
    })
    const [message] = toastError().mock.calls[0] as [string]
    expect(message).toBe(i18n.t('connector.fail.reason.toolOauthFailed'))
  })

  it('向导开着：同席位失败零 toast，内联错误直接上桶文案；取消关闭后卡片驱动仍在', async () => {
    await renderMarket([])
    // A DIFFERENT cause than the sibling tests — the module-level dedupe map
    // persists across tests in this process.
    act(() => {
      pushFailure({ connectorId: 'tianyancha', reason: 'network_error', detail: 'network' })
    })
    const [, options] = toastError().mock.calls[0] as [string, { action: { label: string; onClick: () => void } }]
    options.action.onClick()
    await waitFor(() => expect(screen.getByTestId('tool-connect-wizard')).toBeTruthy())
    toastError().mockClear()
    // A SECOND failure for the SAME seat while the wizard holds it: no toast.
    act(() => {
      pushFailure({ connectorId: 'tianyancha', reason: 'auth_expired' })
    })
    expect(toastError()).not.toHaveBeenCalled()
    // The wizard's inline error shows the tool reason sentence.
    await waitFor(() => expect(screen.getByTestId('tool-wizard-error').textContent).toBe(i18n.t('connector.fail.reason.authExpired')))
    // Cancel closes the wizard (the failure stays recorded; the seat's card
    // state re-syncs from the store — no half-connected residue).
    fireEvent.click(screen.getByTestId('tool-wizard-cancel'))
    await waitFor(() => expect(screen.queryByTestId('tool-connect-wizard')).toBeNull())
  })

  it('消息席位回归：feishu 失败仍走 bundle 名插值（不含裸键）', async () => {
    await renderMarket([])
    act(() => {
      pushFailure({ connectorId: 'feishu', reason: 'cli_error', detail: 'tool_error' })
    })
    const [message] = toastError().mock.calls[0] as [string]
    expect(message).toBe(i18n.t('connector.fail.detail.toolError', { name: i18n.t('connector.bundle.feishu.name') }))
    expect(message).not.toContain('connector.bundle.')
  })
})
