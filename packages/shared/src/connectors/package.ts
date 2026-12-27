/**
 * POO-512/513 U1 — the connector PACKAGE contract (pure data, renderer-safe).
 *
 * A package is the per-bundle DECLARATION of what connecting it means: the
 * card copy keys and icon (名片), what the connection is capable of
 * (capabilities), how its connect flow authenticates (auth), and which
 * components ride with the package (session tools + the messaging channel).
 * The renderer reads packages to render the connectors page WITHOUT any
 * per-connector branching; the main process dispatches connect flows by
 * auth.flow. Values live in packages/{feishu,wecom,wechat,dingtalk}.ts and
 * are assembled in packages.ts.
 *
 * The declared copy strings (welcome + messaging copy) are zh-Hans literals
 * served verbatim from the platform side — 裁决 4「服务端固定回复只做 zh-Hans」.
 */

import { CONNECTOR_PACKAGES } from './packages'
import type { ConnectorId } from './types'
import type { ConnectorIconId } from './catalog'

/**
 * How ONE package's connect flow authenticates. Each value has exactly one
 * implementation in the main process (dispatched in handlers/connectors.ts):
 * 'lark-cli-device' = bundled lark-cli device authorization (POO-486 U2),
 * 'dws-device-admin' = bundled dws CLI + org admin approval (POO-486 U3),
 * 'wecom-qr-or-credentials' = WeCom robot QR or hand-filled credentials
 * (POO-486 U3), 'wechat-qr-gateway' = WeChat QR through the messaging
 * gateway (POO-486 U4).
 */
export type ConnectorAuthFlow =
  | 'lark-cli-device'
  | 'dws-device-admin'
  | 'wecom-qr-or-credentials'
  | 'wechat-qr-gateway'

/**
 * The messaging channel component a package may carry: which platform it
 * bridges to, whether the owner sees a first-message hint on the card, the
 * optional welcome message sent once after connecting (feishu), and the four
 * fixed platform-side replies of the owner gate (POO-513).
 */
export interface ConnectorMessagingComponent {
  platform: 'lark' | 'wechat'
  /** Show the PAGE-03 hint on the connected card until the first owner message. */
  firstMessageHint: boolean
  /** feishu: the welcome message sent to the owner right after connecting. */
  welcome?: string
  copy: {
    strangerReply: string
    claimAccepted: string
    targetUnavailable: string
    scopeInactive: string
  }
}

/** One bundle's full declaration (id/nameKey/taglineKey/icon + capabilities/auth/components). */
export interface ConnectorPackage {
  id: ConnectorId
  /** i18n key of the display name (e.g. connector.bundle.feishu.name). */
  nameKey: string
  /** i18n key of the one-line value proposition. */
  taglineKey: string
  /** Icon identifier; the UI maps it to the brand mark or a lucide glyph. */
  icon: ConnectorIconId
  capabilities: { data: boolean; messaging: boolean }
  auth: { flow: ConnectorAuthFlow; requiresAdmin: boolean }
  components: {
    /** Registered session tool names this package brings (session-tools-core). */
    tools: readonly string[]
    messaging?: ConnectorMessagingComponent
  }
  recommended: boolean
}

/** Package declaration for a connector id, or undefined for a foreign id. */
export function getConnectorPackage(id: string): ConnectorPackage | undefined {
  return CONNECTOR_PACKAGES.find(pkg => pkg.id === id)
}
