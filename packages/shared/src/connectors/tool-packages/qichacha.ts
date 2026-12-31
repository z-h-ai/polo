/**
 * POO-635 首批 #16 — 企查查 (Qichacha): official, the 递补位 seat (天眼查
 * 验证顺利则两卡都上或顺延第二批，由运营定). Endpoint copied verbatim from
 * the verified WorkBuddy marketplace cache (qcc-company/mcp.json,
 * streamableHttp — NOT SSE). The endpoint answers 401 without a key (probed
 * 2026-12-31); a bare-Authorization API key is the candidate injection,
 * mirroring the proven 天眼查 shape until card E proves Qichacha's own.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const QICHACHA_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'qichacha',
  nameKey: 'connector.tool.qichacha.name',
  taglineKey: 'connector.tool.qichacha.tagline',
  icon: 'building',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: {
    kind: 'apikey',
    fields: [
      {
        id: 'apiKey',
        labelKey: 'connector.tool.qichacha.fields.apiKey.label',
        placeholderKey: 'connector.tool.qichacha.fields.apiKey.placeholder',
        required: true,
        secret: true,
      },
    ],
    injections: [{ kind: 'header', fieldId: 'apiKey', name: 'Authorization' }],
  },
  endpoint: { kind: 'http', url: 'https://agent.qcc.com/mcp/company/stream' },
  probe: {
    status: 'pending',
    note: '端点已核实（WorkBuddy 缓存 qcc-company/mcp.json，streamableHttp 非 SSE）；2026-12-31 无凭据试探 401；裸 Authorization 注入为候选（参照天眼查形态），待 POO-635 卡 E 核实；递补位由运营定',
  },
}
