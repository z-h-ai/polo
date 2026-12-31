/**
 * POO-635 首批 #9 — 天眼查 (Tianyancha): official, the ONE PROVEN apikey
 * seat (POO-635 矩阵要点, P0 第一个端到端). Endpoint and injection copied
 * verbatim from the verified WorkBuddy marketplace cache (tyc-mcp/mcp.json:
 * headers.Authorization = ${TIANYANCHA_API_KEY}; token-schema.json: the API
 * key field) — the key rides the Authorization header as a BARE value, no
 * Bearer prefix, so the injection keeps the '{{value}}' template default.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const TIANYANCHA_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'tianyancha',
  nameKey: 'connector.tool.tianyancha.name',
  taglineKey: 'connector.tool.tianyancha.tagline',
  icon: 'building-2',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: {
    kind: 'apikey',
    fields: [
      {
        id: 'apiKey',
        labelKey: 'connector.tool.tianyancha.fields.apiKey.label',
        placeholderKey: 'connector.tool.tianyancha.fields.apiKey.placeholder',
        required: true,
        secret: true,
      },
    ],
    injections: [{ kind: 'header', fieldId: 'apiKey', name: 'Authorization' }],
  },
  endpoint: { kind: 'http', url: 'https://mcp.tianyancha.com/v1' },
  probe: {
    status: 'pending',
    note: '端点与裸 Authorization 注入已核实（WorkBuddy 缓存 tyc-mcp/mcp.json + token-schema，模板默认 {{value}} 无 Bearer）；2026-12-31 无凭据试探 401；POO-635 卡 E 真连后翻 verified',
  },
}
