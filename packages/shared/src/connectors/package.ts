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
 * 'wecom-qr' = the WeCom robot QR pairing (the official「扫码接入智能机器人」channel; POO-578 U6 removed the hand-filled path)
 * (POO-486 U3), 'wechat-qr-gateway' = WeChat QR through the messaging
 * gateway (POO-486 U4).
 */
export type ConnectorAuthFlow =
  | 'lark-cli-device'
  | 'dws-device-admin'
  | 'wecom-qr'
  | 'wechat-qr-gateway'

/**
 * The messaging channel component a package may carry: which platform it
 * bridges to, whether the owner sees a first-message hint on the card, the
 * optional welcome message sent once after connecting (feishu), and the four
 * fixed platform-side replies of the owner gate (POO-513).
 */
export interface ConnectorMessagingComponent {
  /** POO-495: 'wecom' joins with POO-516 stage 2 (declaration lands with V11). */
  platform: 'lark' | 'wechat' | 'wecom'
  /** Show the PAGE-03 hint on the connected card until the first owner message. */
  firstMessageHint: boolean
  /** feishu: the welcome message sent to the owner right after connecting. */
  welcome?: string
  copy: {
    strangerReply: string
    claimAccepted: string
    targetUnavailable: string
    scopeInactive: string
    /**
     * POO-516 修复轮（ROUTE-14）: the confirmation when a front-desk landing
     * releases the channel's pinned binding. Optional — packages predating
     * the field fall back to the gateway's zh-Hans literal.
     */
    unpinAck?: string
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
  capabilities: {
    data: boolean
    messaging: boolean
    /**
     * POO-516 V1: the read planes the package exposes, per POO-516「读的范围
     * 由连接包的能力声明决定」— the first-insight engine may only query these
     * (plane ids today are the data-carrying connector ids; WeChat declares
     * none). Optional: every package predating the field declares nothing.
     */
    dataPlanes?: readonly string[]
  }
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
