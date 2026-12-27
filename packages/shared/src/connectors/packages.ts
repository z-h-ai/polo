/**
 * POO-512/513 U1 — the four package declarations, assembled.
 *
 * CONNECTOR_PACKAGES order is the connectors-page order (定案页序:
 * 飞书 / 企业微信 / 微信 / 钉钉). Since U2 the catalog derives from this
 * array 1:1, so this order IS the rendered page order.
 */

import type { ConnectorId } from './types'
import type { ConnectorPackage } from './package'
import { DINGTALK_CONNECTOR_PACKAGE } from './packages/dingtalk'
import { FEISHU_CONNECTOR_PACKAGE } from './packages/feishu'
import { WECHAT_CONNECTOR_PACKAGE } from './packages/wechat'
import { WECOM_CONNECTOR_PACKAGE } from './packages/wecom'

/** All four built-in connector packages, in declaration order. */
export const CONNECTOR_PACKAGES: readonly ConnectorPackage[] = [
  FEISHU_CONNECTOR_PACKAGE,
  WECOM_CONNECTOR_PACKAGE,
  WECHAT_CONNECTOR_PACKAGE,
  DINGTALK_CONNECTOR_PACKAGE,
]

/**
 * The bundles offered on the first-run recommendation surface (PAGE-07):
 * exactly the four built-ins, in connectors-page order.
 */
export const RECOMMENDED_CONNECTOR_IDS: readonly ConnectorId[] = ['feishu', 'wecom', 'wechat', 'dingtalk']
