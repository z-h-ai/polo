/**
 * POO-512/513 U1 — the Feishu connector package: data + messaging.
 *
 * The only package carrying BOTH halves: the POO-486 data tools
 * (search/fetch/put_to_library) and the POO-513 messaging channel over the
 * bundled lark-cli device flow. `welcome` is sent to the owner right after
 * the channel becomes ready (once; failure to deliver only logs); the copy
 * quartet is the fixed platform-side owner-gate replies (zh-Hans, 裁决 4).
 */

import type { ConnectorPackage } from '../package'

export const FEISHU_CONNECTOR_PACKAGE: ConnectorPackage = {
  id: 'feishu',
  nameKey: 'connector.bundle.feishu.name',
  taglineKey: 'connector.bundle.feishu.tagline',
  icon: 'feishu',
  capabilities: { data: true, messaging: true },
  auth: { flow: 'lark-cli-device', requiresAdmin: false },
  components: {
    tools: [
      'connector_feishu_search',
      'connector_feishu_fetch',
      'connector_put_to_library',
    ],
    messaging: {
      platform: 'lark',
      firstMessageHint: false,
      welcome: '你好，我是 Polo。以后可以直接在这里交代事情，我会在这里回复。想断开时，在 Polo 的「连接器」页面点一下就行。',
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
