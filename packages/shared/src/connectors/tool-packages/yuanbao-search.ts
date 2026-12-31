/**
 * POO-635 首批 #6 — 元宝搜索 (Yuanbao Search): Tencent-official per the main
 * card, marketplace-listed. NO verified endpoint exists yet (主卡：细节待实现
 * 期验证) — a 2026-12-31 probe of yuanbao.tencent.com/mcp returned a plain
 * web 405, not MCP — so the endpoint stays UNDECLARED and the auth stays a
 * pending candidate. An endpoint-less seat can never pass to 'verified'
 * (validateToolConnectorPackage) and is hidden from the market by its probe.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const YUANBAO_SEARCH_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'yuanbao-search',
  nameKey: 'connector.tool.yuanbao-search.name',
  taglineKey: 'connector.tool.yuanbao-search.tagline',
  icon: 'search',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'oauth' },
  probe: {
    status: 'pending',
    note: '无已核实端点（主卡：待实现期验证）；2026-12-31 探测 yuanbao.tencent.com/mcp 为普通网页 405 非 MCP；端点与鉴权形态待 POO-635 卡 E 核实后补声明',
  },
}
