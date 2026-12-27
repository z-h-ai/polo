/**
 * POO-512/513 U1 — the WeChat connector package: messaging only.
 *
 * No data tools — the WeChat QR gateway bridges ONE p2p conversation to
 * Polo (POO-486 U4 + POO-513). The owner types the first message themselves
 * (firstMessageHint: true — WeChat forbids Polo speaking first), so there is
 * no welcome; the copy quartet is the fixed platform-side owner-gate
 * replies (zh-Hans, 裁决 4).
 */

import type { ConnectorPackage } from '../package'

export const WECHAT_CONNECTOR_PACKAGE: ConnectorPackage = {
  id: 'wechat',
  nameKey: 'connector.bundle.wechat.name',
  taglineKey: 'connector.bundle.wechat.tagline',
  icon: 'wechat',
  capabilities: { data: false, messaging: true },
  auth: { flow: 'wechat-qr-gateway', requiresAdmin: false },
  components: {
    tools: [],
    messaging: {
      platform: 'wechat',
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
