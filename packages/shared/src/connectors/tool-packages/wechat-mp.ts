/**
 * POO-635 首批 #10 — 微信公众号 (WeChat Official Accounts): a THIRD-PARTY
 * service listed on the Tencent Cloud MCP marketplace (卡面标注来源). NO
 * verified endpoint exists yet (主卡：细节待实现期验证), so the endpoint
 * stays UNDECLARED and the auth stays a pending candidate; the package-level
 * probe keeps the seat off the market. The sourceNoteKey is REQUIRED for the
 * marketplace origin.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const WECHAT_MP_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'wechat-mp',
  nameKey: 'connector.tool.wechat-mp.name',
  taglineKey: 'connector.tool.wechat-mp.tagline',
  icon: 'megaphone',
  trust: { origin: 'marketplace', sourceNoteKey: 'connector.tool.wechat-mp.sourceNote' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'oauth' },
  probe: {
    status: 'pending',
    note: '广场收录第三方（卡面标注）；无已核实端点（主卡：待实现期验证）；端点与鉴权形态待 POO-635 卡 E 核实后补声明',
  },
}
