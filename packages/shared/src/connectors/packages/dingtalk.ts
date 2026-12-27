/**
 * POO-512/513 U1 — the DingTalk connector package: data only.
 *
 * The POO-486 org connection with its two read tools, authenticated through
 * the bundled dws CLI device flow that needs the org admin's one-click
 * approval (requiresAdmin: true — the pending state surfaces inside the
 * connect flow, never as card small-print). No messaging channel.
 */

import type { ConnectorPackage } from '../package'

export const DINGTALK_CONNECTOR_PACKAGE: ConnectorPackage = {
  id: 'dingtalk',
  nameKey: 'connector.bundle.dingtalk.name',
  taglineKey: 'connector.bundle.dingtalk.tagline',
  icon: 'dingtalk',
  capabilities: { data: true, messaging: false },
  auth: { flow: 'dws-device-admin', requiresAdmin: true },
  components: {
    tools: [
      'connector_dingtalk_search',
      'connector_dingtalk_fetch',
    ],
  },
  recommended: true,
}
