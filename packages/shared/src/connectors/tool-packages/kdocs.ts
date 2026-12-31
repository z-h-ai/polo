/**
 * POO-635 首批 #3 — 金山文档 (KDocs): the official mcp-center.wps.cn MCP.
 * Endpoint copied verbatim from the verified WorkBuddy marketplace cache
 * (connectors/kdocs/mcp.json) WITHOUT WorkBuddy's static headers — Polo does
 * not send `X-Request-Source: workbuddy` (POO-635 裁决 5: 不冒充他产品头；若
 * 端点强制要求则该席延后). The endpoint answers 200 without a token (probed
 * 2026-12-31), so the declared auth is none — an open endpoint.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const KDOCS_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'kdocs',
  nameKey: 'connector.tool.kdocs.name',
  taglineKey: 'connector.tool.kdocs.tagline',
  icon: 'files',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'none' },
  endpoint: { kind: 'http', url: 'https://mcp-center.wps.cn/skill_hub/mcp' },
  probe: {
    status: 'verified',
    via: 'static',
    checkedAt: '2026-12-31',
    note: '真连验收留证（POO-635 TC06，2026-12-31）：生产 validateMcpConnection 真连 initialize/tools/list 200；会话注册 242 个 mcp__connector-kdocs__* 工具；routeToolCall 真回 tools/call 200（51ms）；断开后消息边界空集。端点核实（WorkBuddy 缓存 kdocs/mcp.json）+ 2026-12-31 无凭据试探 200（开放）；按主卡裁决 5 不发 X-Request-Source: workbuddy 头',
  },
}
