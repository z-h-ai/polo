/**
 * POO-635 首批 #4 — 腾讯问卷 (Tencent Survey): the official wj.qq.com MCP.
 * Endpoint copied verbatim from the verified WorkBuddy marketplace cache
 * (connectors/tencent-survey/mcp.json, streamableHttp). No auth fields in
 * the cached declaration; the endpoint answers 401 without a token (probed
 * 2026-12-31), so the candidate auth is oauth until card E proves it.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const TENCENT_SURVEY_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'tencent-survey',
  nameKey: 'connector.tool.tencent-survey.name',
  taglineKey: 'connector.tool.tencent-survey.tagline',
  icon: 'clipboard-list',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'oauth' },
  endpoint: { kind: 'http', url: 'https://wj.qq.com/api/v2/mcp' },
  probe: {
    status: 'pending',
    note: '端点已核实（WorkBuddy 缓存 tencent-survey/mcp.json，streamableHttp）；2026-12-31 无凭据试探 401，鉴权形态待 POO-635 卡 E 真连核实',
  },
}
