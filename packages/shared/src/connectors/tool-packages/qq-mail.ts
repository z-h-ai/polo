/**
 * POO-635 首批 #2 — QQ 邮箱 (QQ Mail): the official api.mail.qq.com MCP.
 * Endpoint copied verbatim from the verified WorkBuddy marketplace cache
 * (connectors/qq-mail/mcp.json). No auth fields in the cached declaration;
 * the endpoint answers 401 without a token (probed 2026-12-31), so the
 * candidate auth is oauth until card E proves it.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const QQ_MAIL_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'qq-mail',
  nameKey: 'connector.tool.qq-mail.name',
  taglineKey: 'connector.tool.qq-mail.tagline',
  icon: 'mail',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'oauth' },
  endpoint: { kind: 'http', url: 'https://api.mail.qq.com/mcp' },
  probe: {
    status: 'pending',
    note: '端点已核实（WorkBuddy 缓存 qq-mail/mcp.json）；2026-12-31 无凭据试探 401，鉴权形态待 POO-635 卡 E 真连核实',
  },
}
