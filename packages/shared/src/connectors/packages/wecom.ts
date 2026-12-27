/**
 * POO-512/513 U1 — the WeCom (企业微信) connector package: data only.
 *
 * The POO-486 robot connection with its two read tools, authenticated by QR
 * scan or hand-filled credentials. No messaging channel rides this package
 * (企微与钉钉通道 = 不做), so no first-message hint and no owner-gate copy.
 */

import type { ConnectorPackage } from '../package'

export const WECOM_CONNECTOR_PACKAGE: ConnectorPackage = {
  id: 'wecom',
  nameKey: 'connector.bundle.wecom.name',
  taglineKey: 'connector.bundle.wecom.tagline',
  icon: 'wecom',
  capabilities: { data: true, messaging: false },
  auth: { flow: 'wecom-qr-or-credentials', requiresAdmin: false },
  components: {
    tools: [
      'connector_wecom_search',
      'connector_wecom_fetch',
    ],
  },
  recommended: true,
}
