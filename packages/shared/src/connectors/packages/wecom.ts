/**
 * POO-512/513 U1 — the WeCom (企业微信) connector package: data + messaging.
 *
 * The POO-486 robot connection with its two read tools, authenticated by QR
 * scan or hand-filled credentials. POO-516 V11: the messaging channel rides
 * this package over the robot's long connection — the owner types the first
 * message themselves (firstMessageHint: true; the platform forbids Polo
 * speaking first), so there is no welcome; the copy quartet is the fixed
 * platform-side owner-gate replies (zh-Hans, 裁决 4).
 */

import type { ConnectorPackage } from '../package'

export const WECOM_CONNECTOR_PACKAGE: ConnectorPackage = {
  id: 'wecom',
  nameKey: 'connector.bundle.wecom.name',
  taglineKey: 'connector.bundle.wecom.tagline',
  icon: 'wecom',
  capabilities: { data: true, messaging: true },
  auth: { flow: 'wecom-qr-or-credentials', requiresAdmin: false },
  components: {
    tools: [
      'connector_wecom_search',
      'connector_wecom_fetch',
    ],
    messaging: {
      platform: 'wecom',
      firstMessageHint: true,
      copy: {
        strangerReply: '你好，我只服务我的主人。这条通道连不通其他会话。',
        claimAccepted: '认主成功，以后这里就是我们的对话。',
        targetUnavailable: '收到了，但现在暂时没法开工，稍后再试。',
        scopeInactive: '这个空间现在不是 Polo 正在看的空间，先在 Polo 里切过去再聊。',
        unpinAck: '好，这个聊天软件不再固定在刚才那个会话上。',
      },
    },
  },
  recommended: true,
}
