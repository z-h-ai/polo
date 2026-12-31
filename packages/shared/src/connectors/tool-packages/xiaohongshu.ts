/**
 * POO-635 首批 #11 — 小红书 (Xiaohongshu): a third-party publisher
 * (XGenerationLab) listed on the Tencent Cloud MCP marketplace with ~27.4K
 * installs (卡面标注来源). The upstream project is a LOCAL browser-automation
 * server, so the shippable endpoint shape for Polo is unverified (主卡：细节
 * 待实现期验证) — the endpoint stays UNDECLARED, the auth is none (cookie
 * login, no key), and the probe keeps the seat off the market.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const XIAOHONGSHU_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'xiaohongshu',
  nameKey: 'connector.tool.xiaohongshu.name',
  taglineKey: 'connector.tool.xiaohongshu.tagline',
  icon: 'heart',
  trust: { origin: 'marketplace', sourceNoteKey: 'connector.tool.xiaohongshu.sourceNote' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'none' },
  probe: {
    status: 'pending',
    note: '广场收录第三方发布器（卡面标注）；上游为本地浏览器自动化形态，随客户端分发的端点形态待 POO-635 卡 E 核实后补声明',
  },
}
