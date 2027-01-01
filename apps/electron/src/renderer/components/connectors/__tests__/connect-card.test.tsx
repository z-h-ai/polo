/**
 * POO-664 U5 — the ConnectCard reconnecting state (FEED-06):
 *   - status connected + messaging.state 'reconnecting' → the amber
 *     「连接中断，正在重连」 pill ( Spinner + reminder tokens, NOT green) and
 *     `data-messaging-state="reconnecting"` on the root;
 *   - messaging.state 'ready' → the green「✓ 已连接」pill unchanged;
 *   - both variants (market + setup) flip; `data-status` stays `connected`.
 *
 * Mount recipe: ConnectCard ONLY (no market view) — the i18n default
 * instance + Happy DOM; the brand tile is mocked (its real SVG imports
 * belong to the interaction suites).
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { ConnectionInstance, ConnectorPackage } from '@polo-ai/shared/connectors'

mock.module('@/components/connectors/ConnectorBrandIcon', () => ({
  ConnectorBrandIcon: () => null,
}))

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
HTMLElement.prototype.scrollIntoView ??= () => {}
await setupI18n()
// Happy DOM's navigator has no language — pin zh-Hans explicitly (the key
// assertions below read the zh-Hans copy).
await i18n.changeLanguage('zh-Hans')

const { ConnectCard } = await import('@/components/connectors/ConnectCard')

const PKG = {
  id: 'feishu',
  nameKey: 'connector.name.feishu',
  taglineKey: 'connector.tagline.feishu',
  auth: { flow: 'device_code' },
  components: {},
  capabilities: {},
} as unknown as ConnectorPackage

function makeInstance(messagingState: 'ready' | 'reconnecting'): ConnectionInstance {
  return {
    connectorId: 'feishu',
    status: 'connected',
    connectedAt: new Date().toISOString(),
    messaging: { state: messagingState, firstInboundAt: new Date().toISOString() },
  }
}

let container: HTMLElement | null = null
let root: Root | null = null

async function mountCard(instance: ConnectionInstance | null, variant: 'market' | 'setup' = 'market'): Promise<HTMLElement> {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  root.render(createElement(I18nextProvider, { i18n }, createElement(ConnectCard, {
    pkg: PKG,
    instance,
    onConnect: () => {},
    onDisconnect: () => {},
    onDisconnectRequest: () => {},
    onRequestPairing: () => {},
    variant,
  })))
  await Bun.sleep(30)
  return container
}

beforeEach(() => {
  document.body.innerHTML = ''
  container = null
  root = null
})

afterEach(() => {
  root?.unmount()
  container?.remove()
})

describe('ConnectCard reconnecting (POO-664 U5)', () => {
  it('messaging reconnecting → amber pill copy + data-messaging-state, data-status stays connected', async () => {
    const el = await mountCard(makeInstance('reconnecting'))
    expect(el.querySelector('[data-testid="connector-card-feishu"]')?.getAttribute('data-messaging-state')).toBe('reconnecting')
    expect(el.querySelector('[data-testid="connector-card-feishu"]')?.getAttribute('data-status')).toBe('connected')
    const badge = el.querySelector('[data-testid="connector-status-badge-feishu"]')
    expect(badge).toBeDefined()
    expect(badge!.textContent).toContain('连接中断，正在重连')
    // The reminder tokens (amber), NOT the success green.
    expect(badge!.className).toContain('bg-info/10')
    expect(badge!.className).toContain('text-info-text')
    expect(badge!.className).not.toContain('text-success')
  })

  it('messaging ready → the green pill is unchanged', async () => {
    const el = await mountCard(makeInstance('ready'))
    expect(el.querySelector('[data-testid="connector-card-feishu"]')?.getAttribute('data-messaging-state')).toBe('ready')
    const badge = el.querySelector('[data-testid="connector-status-badge-feishu"]')
    expect(badge!.textContent).not.toContain('连接中断')
    expect(badge!.className).toContain('bg-success/10')
    expect(badge!.className).toContain('text-success')
  })

  it('the setup variant flips to the amber pill too', async () => {
    const el = await mountCard(makeInstance('reconnecting'), 'setup')
    const badge = el.querySelector('[data-testid="connector-status-badge-feishu"]')
    expect(badge!.textContent).toContain('连接中断，正在重连')
    expect(badge!.className).toContain('bg-info/10')
  })
})
