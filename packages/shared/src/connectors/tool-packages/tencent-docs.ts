/**
 * POO-635 首批 #1 — 腾讯文档 (Tencent Docs): the official docs.qq.com MCP.
 * Endpoint copied verbatim from the verified WorkBuddy marketplace cache
 * (connectors/tencent-docs/mcp.json). No auth fields in the cached
 * declaration; the endpoint answers 401 without a token (probed
 * 2026-12-31), so the candidate auth is oauth until card E proves it.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const TENCENT_DOCS_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'tencent-docs',
  nameKey: 'connector.tool.tencent-docs.name',
  taglineKey: 'connector.tool.tencent-docs.tagline',
  icon: 'file-text',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'oauth' },
  endpoint: { kind: 'http', url: 'https://docs.qq.com/openapi/mcp' },
  probe: {
    status: 'pending',
    note: '端点已核实（WorkBuddy 缓存 tencent-docs/mcp.json）；2026-12-31 无凭据试探 401，鉴权形态待 POO-635 卡 E 真连核实',
  },
}
